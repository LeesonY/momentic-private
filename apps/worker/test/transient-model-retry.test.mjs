import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReadableStream } from 'node:stream/web';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseContract } from '@localqa/contracts';
import { DomainError } from '@localqa/domain';
import { createGateway, createOpenAIAdapter } from '@localqa/model-gateway';
import {
  BoundModel,
  RuntimeClient,
  compileRegression,
  PLAN_ATTEMPT_LIMIT,
} from '@localqa/orchestrator';
import { StorageError } from '@localqa/storage';
import {
  DEFAULT_TRANSIENT_MODEL_RETRY_DELAYS_MS,
  Worker,
  failureOutcome,
  isRetryableTransientModelRecord,
  runWithTransientModelRetry,
  testDataNamePrefixForCase,
} from '../dist/index.js';
import {
  MAX_MODEL_TIMEOUT_RETRIES,
  TRANSIENT_MODEL_RETRY_WINDOW_MS,
  runActiveTimeRemainingMs,
} from '../dist/transient-model-retry.js';

const encoder = new TextEncoder();

function sseStream(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

function makeGatewayProfile() {
  return {
    id: 'b3111111-1111-4111-8111-111111111111',
    version: 1,
    name: 'P24 retry contract fixture',
    endpoint: 'https://provider.fixture.test/v1',
    configuredModelId: 'fixture-model',
    kind: 'openai_compatible',
    dataBoundary: 'external',
    capabilities: {
      structuredOutput: true,
      nativeTools: false,
      imageInput: false,
    },
    responseFormat: 'json_object',
    status: 'ready',
    encryptedApiKey: 'fixture-secret',
    approvedFallbackIds: [],
  };
}

function makeGatewayCallInput(profileId, timeoutMs = 30_000) {
  return {
    taskId: 'b3111111-1111-4111-8111-111111111112',
    profileId,
    role: 'executor',
    purpose: 'decide',
    contextVersion: 1,
    promptVersion: 'fixture',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Return done JSON' }] },
    ],
    outputSchema: {
      type: 'object',
      properties: { done: { type: 'boolean' } },
      required: ['done'],
      additionalProperties: false,
    },
    approvedImageIds: [],
    toolSchemas: [],
    timeoutMs,
  };
}

function makeSnapshot(pageId, stateVersion = 1, includeNameField = false) {
  return parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId,
    frameIds: ['main'],
    displayUrl: 'http://fixture.local/orders',
    title: 'Orders',
    responseStatus: 200,
    capturedAt: '2026-12-09T00:00:00.000Z',
    stateVersion,
    viewport: { width: 1280, height: 720 },
    nodes: [
      {
        nodeId: 'main_btn_1',
        frameId: 'main',
        role: 'button',
        name: includeNameField ? '保存' : '查询',
        text: includeNameField ? '保存' : '查询',
        visible: true,
        enabled: true,
        bounds: { left: 10, top: 10, width: 80, height: 32 },
      },
      ...(includeNameField
        ? [
            {
              nodeId: 'main_input_1',
              frameId: 'main',
              role: 'textbox',
              inputType: 'text',
              name: '名称',
              text: '',
              placeholder: '名称',
              visible: true,
              enabled: true,
              bounds: { left: 10, top: 60, width: 220, height: 32 },
            },
          ]
        : []),
    ],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  });
}

function makeCaseDefinition(projectId, runId, caseId) {
  return parseContract('CaseDefinition', {
    id: caseId,
    runId,
    projectId,
    title: '瞬时模型重试测试用例',
    summary: '验证单步只读模型失败短退避重试且不重放浏览器动作',
    preconditions: [],
    outline: ['打开订单列表并点击查询'],
    criteria: [
      {
        id: 'c_1',
        kind: 'semantic',
        description: '页面显示查询结果',
        sourceRef: 'session:planner',
        sourceKind: 'inferred',
      },
    ],
    version: 1,
  });
}

function makeRun(projectId, runId, options = {}) {
  const profileId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  return parseContract('Run', {
    id: runId,
    projectId,
    creatorId: randomUUID(),
    targetUrl: 'http://fixture.local/orders',
    executionMode: options.executionMode ?? 'smoke',
    status: 'running',
    phase: options.phase ?? 'execute',
    completion: 'none',
    terminationReason: null,
    contextVersion: 1,
    version: 1,
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    effectiveConfig: {
      allowedOrigins: ['http://fixture.local'],
      actionPolicy: options.writeKind ? 'approved_workflows' : 'non_submitting',
      taskIntent: 'flow',
      writeScope: options.writeKind ? ['http://fixture.local'] : [],
      authProfileVersion: null,
      environmentVersion: null,
      knowledgeVersionIds: [],
      models: {
        coordinator: { profileId, version: 1 },
        explorer: { profileId, version: 1 },
        executor: { profileId, version: 1 },
        reproducer: { profileId, version: 1 },
        assertion: { profileId, version: 1 },
      },
      budget: {
        maxCases: 10,
        maxPages: 10,
        maxDepth: 2,
        maxActiveSeconds: 1800,
        maxActionsPerCase: 5,
        maxActions: 100,
        maxModelCalls: 100,
        maxReproductions: 3,
        concurrency: 2,
        maxTotalTokens: 500000,
      },
    },
    budgetUsed: {
      activeSeconds: options.activeSeconds ?? 0,
      actions: 0,
      modelCalls: 0,
      reproductions: 0,
      totalTokens: 0,
    },
  });
}

function isReportRequest(payload) {
  const required = payload?.outputSchema?.required;
  return Array.isArray(required) && required.includes('bug');
}

function okReportRecord(status = 'passed') {
  return {
    requestResult: 'ok',
    errorCode: null,
    providerCalls: 1,
    repairCount: 0,
    rawOutput: '{"status":"ok"}',
    data: {
      status,
      summary: '已完成核验',
      criteria: [
        {
          criterionId: 'c_1',
          result: status === 'issue_found' ? 'failed' : 'passed',
          reason: status === 'issue_found' ? '复现缺陷成功' : '符合验收标准',
        },
      ],
      verified: ['页面已核验'],
      gaps: [],
      bug:
        status === 'issue_found'
          ? {
              title: '订单查询异常',
              severity: 'medium',
              expected: '返回筛选结果',
              actual: '结果未更新',
              reproSteps: ['打开订单页', '点击查询'],
            }
          : null,
      reproStepActions: status === 'issue_found' ? [{ index: 1, seq: 1 }] : [],
    },
  };
}

function malformedRecord() {
  return {
    requestResult: 'malformed',
    errorCode: 'VALIDATION_ERROR',
    providerCalls: 3,
    repairCount: 2,
    providerStatus: undefined,
    validationFailureKind: 'invalid_json',
    outputShapeDiagnostics: [
      {
        lengthBucket: '1-64',
        containsCodeFence: false,
        hasOpeningBrace: false,
        hasClosingBrace: false,
        finishReason: 'stop',
        contentChannel: 'nonempty',
        toolCallCount: 'none',
      },
    ],
    rawOutput: 'redacted-safe-sample',
    data: null,
  };
}

function okDecisionRecord(done = true, toolCalls = []) {
  return {
    requestResult: 'ok',
    errorCode: null,
    providerCalls: 1,
    repairCount: 0,
    rawOutput: '{"done":true}',
    data: {
      done,
      toolCalls,
      note: done ? '完成检查' : '点击查询按钮',
    },
  };
}

function timeoutRecord() {
  return {
    requestResult: 'timeout',
    errorCode: 'MODEL_TIMEOUT',
    providerCalls: 1,
    repairCount: 0,
    rawOutput: '',
    latencyMs: 60_000,
    data: null,
  };
}

function sse200UnavailableRecord(
  providerStatus = undefined,
  providerCalls = 1,
) {
  return {
    requestResult: 'unavailable',
    errorCode: 'SERVICE_UNAVAILABLE',
    ...(providerStatus === undefined ? {} : { providerStatus }),
    providerFailureSource: 'upstream_error',
    providerRetriesExhausted: providerCalls === 3,
    providerCalls,
    repairCount: 0,
    rawOutput: '{"error":{"message":"upstream temporary overload"}}',
    latencyMs: 850,
    data: null,
  };
}

function sse200RateLimitedRecord() {
  return {
    requestResult: 'rate_limited',
    errorCode: 'RATE_LIMITED',
    providerStatus: 429,
    providerCalls: 1,
    repairCount: 0,
    rawOutput: '{"error":{"message":"rate limit","status":429}}',
    latencyMs: 420,
    data: null,
  };
}

function httpGatewayRetriedRecord(status) {
  return {
    requestResult: status === 429 ? 'rate_limited' : 'unavailable',
    errorCode: status === 429 ? 'RATE_LIMITED' : 'SERVICE_UNAVAILABLE',
    providerStatus: status,
    providerCalls: 3,
    repairCount: 0,
    rawOutput: '{"error":{"message":"upstream busy"}}',
    latencyMs: 6500,
    data: null,
  };
}

function preResponseTransportErrorRecord() {
  return {
    requestResult: 'unavailable',
    errorCode: 'SERVICE_UNAVAILABLE',
    providerCalls: 3,
    repairCount: 0,
    rawOutput: '',
    latencyMs: 6200,
    data: null,
  };
}

function circuitBlockedMockRecord() {
  return {
    requestResult: 'unavailable',
    errorCode: 'SERVICE_UNAVAILABLE',
    providerCalls: 0,
    repairCount: 0,
    rawOutput: '',
    latencyMs: 0,
    data: null,
  };
}

function createTaskHarness(t, config = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p24-retry-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const role = config.role ?? 'executor';
  const stage = config.stage ?? (role === 'explorer' ? 'explore' : 'execute');
  const projectId = randomUUID();
  const runId = randomUUID();
  const taskId = randomUUID();
  const caseId = randomUUID();
  const pageId = randomUUID();
  const run = makeRun(projectId, runId, {
    executionMode: config.executionMode ?? 'smoke',
    phase: stage,
    writeKind: config.writeKind,
    ...(config.activeSeconds === undefined
      ? {}
      : { activeSeconds: config.activeSeconds }),
  });
  const definition =
    role === 'explorer'
      ? undefined
      : makeCaseDefinition(projectId, runId, caseId);
  const additionalCases =
    typeof config.additionalCases === 'function'
      ? config.additionalCases(projectId, runId)
      : (config.additionalCases ?? []);
  const taskCases = [
    { id: taskId, definition },
    ...additionalCases.map((caseDefinition) => ({
      id: randomUUID(),
      definition: caseDefinition,
    })),
  ];
  let activeCase = taskCases[0];
  let claimIndex = 0;

  let stateVersion = 1;
  let currentSnap = makeSnapshot(
    pageId,
    stateVersion,
    config.includeNameField ?? false,
  );
  let stepSeq = 0;

  const events = {
    decideCalls: 0,
    reportCalls: 0,
    totalModelCalls: 0,
    heartbeats: 0,
    deferOutageCalls: [],
    finishes: [],
    stops: [],
    toolCalls: [],
    reservations: [],
    settlements: [],
  };

  const runtime = {
    async claim() {
      if (claimIndex >= taskCases.length) return null;
      activeCase = taskCases[claimIndex++];
      return {
        task: { id: activeCase.id, runId, role },
        fencingToken: 1,
        leaseToken: 'lease-tok',
        contextVersion: 1,
      };
    },
    async heartbeat(proof) {
      events.heartbeats += 1;
      if (config.onHeartbeat) {
        return config.onHeartbeat(events.heartbeats, proof);
      }
      return { contextVersion: proof.contextVersion, cancelRequested: false };
    },
    async work() {
      return {
        stage,
        task: { id: activeCase.id, role },
        run,
        targetUrl: run.targetUrl,
        contextId: randomUUID(),
        tlsPolicy: 'strict',
        withoutSignIn: true,
        ...(activeCase.definition ? { definition: activeCase.definition } : {}),
        ...(role === 'reproducer'
          ? {
              finding: {
                id: randomUUID(),
                title: '订单查询异常',
                expected: '筛选后更新列表',
                actual: '列表无变化',
                reproSteps: ['打开订单页', '点击查询'],
              },
            }
          : {}),
        ...(config.extraWork ?? {}),
      };
    },
    async requireAnonymousOrInput() {
      return true;
    },
    async grant(_proof, call) {
      stepSeq += 1;
      return {
        id: randomUUID(),
        call,
        reservation: { id: randomUUID(), requestId: randomUUID(), amount: {} },
        ...(config.writeKind && ['click', 'press'].includes(call.name)
          ? { businessWriteKind: config.writeKind }
          : {}),
        step: parseContract('Step', {
          id: randomUUID(),
          runId,
          taskId: activeCase.id,
          caseId: activeCase.definition?.id ?? null,
          seq: stepSeq,
          toolName: call.name,
          status: 'running',
          summary: 'grant',
          targetDescription: call.name,
          evidenceRefs: [],
          createdAt: '2026-12-09T00:00:00.000Z',
          finishedAt: null,
        }),
      };
    },
    async record() {},
    async upload(_proof, artifact) {
      return { ...artifact, id: artifact.id ?? randomUUID() };
    },
    async deferModelOutage(_proof, failure) {
      events.deferOutageCalls.push(failure);
      if (config.deferModelOutage) {
        return config.deferModelOutage(failure, events.deferOutageCalls.length);
      }
      return false;
    },
    async model(proof, callRole, payload, criterionId, signal) {
      events.totalModelCalls += 1;
      const report = isReportRequest(payload);
      if (report) events.reportCalls += 1;
      else events.decideCalls += 1;

      const reservationId = randomUUID();
      events.reservations.push({
        reservationId,
        attempt: events.totalModelCalls,
        kind: report ? 'report' : 'decide',
      });
      if (config.onModel) {
        const result = await config.onModel({
          proof,
          role: callRole,
          payload,
          criterionId,
          signal,
          isReport: report,
          decideCall: events.decideCalls,
          reportCall: events.reportCalls,
          totalCall: events.totalModelCalls,
          currentSnapshot: () => currentSnap,
          reservationId,
        });
        events.settlements.push({
          reservationId,
          status: result.requestResult,
          errorCode: result.errorCode ?? null,
        });
        return result;
      }
      const fallback = report ? okReportRecord() : okDecisionRecord(true, []);
      events.settlements.push({
        reservationId,
        status: fallback.requestResult,
        errorCode: null,
      });
      return fallback;
    },
    async finish(proof, result, results, reasonCode) {
      events.finishes.push({
        taskId: proof.taskId,
        result,
        results,
        reasonCode,
      });
    },
    async stop(_proof, reason, failure) {
      events.stops.push({ reason, failure });
    },
  };

  const browser = {
    async createSession() {
      return {
        id: randomUUID(),
        activePageId: pageId,
        getPageById() {
          return undefined;
        },
        async cancel() {},
        async executeTool(call) {
          events.toolCalls.push(call);
          if (call.name === 'capture') {
            const file = join(
              scratch,
              activeCase.id,
              `shot-${events.toolCalls.length}.png`,
            );
            writeFileSync(file, Buffer.from([137, 80, 78, 71]));
            return {
              status: 'succeeded',
              reasonCode: null,
              data: {
                id: randomUUID(),
                projectId,
                runId,
                kind: 'screenshot',
                status: 'available',
                bytes: 4,
                sha256: null,
                contentUrl: pathToFileURL(file).href,
                redaction: 'not_needed',
                error: null,
                createdAt: '2026-12-09T00:00:00.000Z',
                taskId: activeCase.id,
                stepId: null,
                caseId: activeCase.definition?.id ?? null,
                snapshotId: null,
              },
            };
          }
          stateVersion += 1;
          currentSnap = makeSnapshot(
            pageId,
            stateVersion,
            config.includeNameField ?? false,
          );
          return {
            status: 'succeeded',
            reasonCode: null,
            data: currentSnap,
          };
        },
        async close() {},
      };
    },
    async close() {},
  };

  const worker = new Worker({
    runtime,
    browser,
    scratch,
    heartbeatMs: config.heartbeatMs ?? 5000,
    leaseSeconds: config.leaseSeconds ?? 45,
    transientModelRetryDelaysMs: config.delaysMs ?? [0, 0],
  });

  return {
    worker,
    runtime,
    browser,
    events,
    scratch,
    pageId,
    taskId,
    run,
    definition,
  };
}

async function checkRetryAfterSave(t, decisionFailure, reportFailure) {
  const decisions = [];
  const reports = [];
  const writes = [];
  const h = createTaskHarness(t, {
    role: 'executor',
    writeKind: 'save',
    includeNameField: true,
    deferModelOutage: () => true,
    onModel({ isReport, decideCall, reportCall, payload, currentSnapshot }) {
      if (isReport) {
        reports.push(structuredClone(payload.messages));
        if (reportCall === 1 && reportFailure) return reportFailure;
        return okReportRecord('passed');
      }
      if (decideCall === 1) {
        const snap = currentSnapshot();
        return okDecisionRecord(false, [
          {
            name: 'click',
            args: {
              target: {
                nodeId: 'main_btn_1',
                frameId: 'main',
                pageId: snap.pageId,
                snapshotId: snap.snapshotId,
              },
            },
          },
        ]);
      }
      decisions.push(structuredClone(payload.messages));
      if (decideCall === 2) return decisionFailure;
      return okDecisionRecord(true, []);
    },
  });
  h.runtime.record = async (_proof, grant, status) => {
    if (grant.businessWriteKind) writes.push([grant.businessWriteKind, status]);
  };
  const createSession = h.browser.createSession;
  h.browser.createSession = async () => {
    const session = await createSession();
    const executeTool = session.executeTool;
    session.executeTool = async (call, options) => {
      if (call.name === 'click') {
        options.onWritePhase('pre_dispatch');
        options.onWritePhase('dispatching');
        options.onWriteEvidence({ mutationObserved: true });
      }
      return executeTool(call, options);
    };
    return session;
  };
  assert.equal(await h.worker.once(), true);
  assert.equal(h.events.decideCalls, 3);
  assert.equal(h.events.reportCalls, reportFailure ? 2 : 1);
  assert.deepEqual(decisions[1], decisions[0]);
  if (reportFailure) assert.deepEqual(reports[1], reports[0]);
  assert.deepEqual(writes, [['save', 'succeeded']]);
  for (const name of ['click', 'capture', 'observe']) {
    assert.equal(
      h.events.toolCalls.filter((call) => call.name === name).length,
      1,
      name,
    );
  }
  assert.equal(h.events.deferOutageCalls.length, 0);
  assert.equal(h.events.finishes.length, 1);
  assert.equal(h.events.finishes[0].result.agentReport.status, 'passed');
  assert.equal(h.events.stops.length, 0);
}

test('a completed business write is not replayed when the next model decision times out and recovers', (t) =>
  checkRetryAfterSave(t, timeoutRecord()));

test('gateway exhaustion on both decision and report retries the same inputs without replaying a completed save', (t) =>
  checkRetryAfterSave(
    t,
    sse200UnavailableRecord(undefined, 3),
    sse200UnavailableRecord(undefined, 3),
  ));

test('Worker does not repair, defer or dispatch an interrupted Responses turn', async (t) => {
  const profile = {
    ...makeGatewayProfile(),
    endpoint: 'https://provider.fixture.test/v1/responses',
    responseFormat: 'json_schema',
  };
  const tool = {
    type: 'function_call',
    call_id: 'call_1',
    name: 'click',
    arguments: '{}',
    status: 'completed',
  };
  const event = (value) => `data: ${JSON.stringify(value)}\n\n`;
  const delta = event({
    type: 'response.function_call_arguments.delta',
    delta: 'partial',
  });
  const terminal = event({
    type: 'response.completed',
    response: { object: 'response', status: 'completed', output: [tool] },
  });
  const cases = [
    [
      'unterminated tool',
      () =>
        new Response(terminal.trimEnd(), {
          headers: { 'content-type': 'text/event-stream' },
        }),
    ],
    [
      'truncated tool',
      () =>
        Response.json({
          object: 'response',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [tool],
        }),
    ],
    [
      'stream failed',
      () =>
        new Response(delta + event({ type: 'error', code: 'server_error' }), {
          headers: { 'content-type': 'text/event-stream' },
        }),
    ],
    [
      'unsupported schema',
      () => Response.json({ error: { code: 'invalid_json_schema' } }),
    ],
    [
      'invalid prompt',
      () =>
        Response.json({
          status: 'failed',
          output: [],
          error: { code: 'invalid_prompt' },
        }),
    ],
    [
      'invalid image',
      () =>
        new Response(
          event({
            type: 'response.failed',
            response: {
              status: 'failed',
              output: [],
              error: { code: 'invalid_image_format' },
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    ],
    [
      'tool delta without terminal',
      () =>
        new Response(delta, {
          headers: { 'content-type': 'text/event-stream' },
        }),
    ],
  ];
  for (const [label, reply] of cases) {
    await checkInterruptedTurn(t, profile, label, reply);
  }
});

const streamReply = (data) =>
  new Response(data, { headers: { 'content-type': 'text/event-stream' } });
const chatFrame = (...deltas) =>
  `data: ${JSON.stringify({ choices: deltas.map((delta) => ({ delta })) })}\n\n`;
const toolFragment = {
  tool_calls: [{ index: 0, function: { arguments: '{' } }],
};
const chatToolFrame = (args, finish_reason = null) =>
  `data: ${JSON.stringify({
    choices: [
      {
        delta: { tool_calls: [{ index: 0, function: { arguments: args } }] },
        finish_reason,
      },
    ],
  })}\n\n`;

for (const [label, reply, chat = false] of [
  [
    'Responses JSON EOF in tool arguments',
    () =>
      new Response(
        '{"status":"in_progress","output":[{"type":"function_call","arguments":"{',
        {
          headers: { 'content-type': 'application/json' },
        },
      ),
  ],
  [
    'Responses tool delta without a separating blank line',
    () =>
      streamReply(
        'data: {"type":"response.function_call_arguments.delta","delta":"{"}\n' +
          'data: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_error"},"output":[]}}\n\n',
      ),
  ],
  [
    'Responses malformed named tool delta',
    () =>
      streamReply(
        'event: response.function_call_arguments.delta\ndata: {"delta":"{\n\n',
      ),
  ],
  [
    'Responses mismatched tool event name',
    () =>
      streamReply(
        'event: response.created\ndata: {"type":"response.function_call_arguments.delta","delta":"{"}\n\n',
      ),
  ],
  [
    'Responses named tool event with a JSON string instead of an object',
    () =>
      streamReply(
        'event: response.function_call_arguments.delta\ndata: "{"\n\n',
      ),
  ],
  [
    'Chat oversized content and tool call in one delta',
    () =>
      streamReply(chatFrame({ content: 'x'.repeat(66000), ...toolFragment })),
    true,
  ],
  [
    'Chat cumulative text limit with a simultaneous tool call',
    () =>
      streamReply(
        chatFrame({ content: 'x'.repeat(65420) }) +
          chatFrame({ content: 'x'.repeat(32), ...toolFragment }),
      ),
    true,
  ],
  [
    'Chat oversized choice followed by a tool choice in the same frame',
    () => streamReply(chatFrame({ content: 'x'.repeat(66000) }, toolFragment)),
    true,
  ],
  [
    'Chat tool stream exceeding the output limit',
    () => streamReply(chatToolFrame('{') + chatToolFrame('x'.repeat(66000))),
    true,
  ],
  [
    'Chat tool stream exceeding the limit only after reconstruction',
    () =>
      streamReply(
        chatToolFrame('x'.repeat(65350), 'tool_calls') + 'data: [DONE]\n\n',
      ),
    true,
  ],
]) {
  test(`Worker never retries ${label}`, async (t) => {
    const profile = makeGatewayProfile();
    if (!chat) profile.endpoint += '/responses';
    const record = await checkInterruptedTurn(t, profile, label, reply);
    assert.equal(record.receivedContent, true);
    assert.equal(
      record.errorCode,
      chat ? 'MODEL_OUTPUT_TRUNCATED' : 'VALIDATION_ERROR',
    );
    assert.equal(record.data, null);
    assert.equal(record.repairCount, 0);
    assert.doesNotMatch(record.rawOutput, /arguments|delta|xxxx/);
  });
}

test('plain Chat text truncation keeps the bounded decision and report repair budgets', async (t) => {
  const profile = makeGatewayProfile();
  for (const stage of ['decide', 'report']) {
    let sent = 0;
    const gateway = createGateway({
      profiles: [profile],
      decryptKey: () => 'fixture-only',
      adapter: createOpenAIAdapter(
        async () => {
          sent++;
          return streamReply(chatFrame({ content: 'x'.repeat(66000) }));
        },
        { stream: true },
      ),
    });
    const h = createTaskHarness(t, {
      onModel({ isReport }) {
        if (stage === 'report' && !isReport) return okDecisionRecord();
        return gateway.generateDecision(makeGatewayCallInput(profile.id));
      },
    });
    await h.worker.once();
    assert.equal(sent, stage === 'decide' ? 3 : 2);
    assert.equal(h.events.finishes.length, 1);
    assert.equal(
      h.events.toolCalls.some((call) => call.name === 'click'),
      false,
    );
  }
});

const partialChatTool =
  '{"choices":[{"message":{"tool_calls":[{"function":{"name":"click","arguments":"{';
for (const [label, reply] of [
  [
    'Chat SSE length in tool arguments',
    () => streamReply(chatToolFrame('{', 'length') + 'data: [DONE]\n\n'),
  ],
  [
    'Chat SSE EOF in the first tool frame',
    () =>
      streamReply(
        'data: ' + partialChatTool.replace('message', 'delta') + '\n',
      ),
  ],
  [
    'Chat JSON EOF in tool arguments',
    () =>
      new Response(partialChatTool, {
        headers: { 'content-type': 'application/json' },
      }),
  ],
  [
    'Chat JSON timeout in tool arguments',
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(partialChatTool));
          },
          pull() {
            throw Object.assign(new Error('interrupted'), {
              code: 'UND_ERR_BODY_TIMEOUT',
            });
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
  ],
]) {
  test(`Worker never retries ${label}`, async (t) => {
    for (const stream of label.includes('JSON') ? [false, true] : [true]) {
      const record = await checkInterruptedTurn(
        t,
        makeGatewayProfile(),
        label,
        reply,
        stream,
      );
      assert.equal(record.receivedContent, true);
      assert.equal(record.data, null);
      assert.equal(record.repairCount, 0);
      assert.doesNotMatch(record.rawOutput, /arguments|click/);
      if (label.includes('timeout'))
        assert.equal(record.errorCode, 'MODEL_TIMEOUT');
    }
  });
}

const partialJsonChunkWithToolDelta = JSON.stringify({
  id: 'fixture-chunk',
  object: 'chat.completion.chunk',
  choices: [
    {
      index: 0,
      delta: {
        tool_calls: [
          {
            index: 0,
            id: 'call_1',
            type: 'function',
            function: {
              name: 'click',
              arguments: '{"partial_tool_body_marker":',
            },
          },
        ],
      },
      finish_reason: null,
    },
  ],
});
const chatMessageToolWithServerError = JSON.stringify({
  id: 'fixture-error-with-tool',
  object: 'chat.completion',
  error: { code: 'server_error', message: 'temporary upstream error' },
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: {
              name: 'click',
              arguments: JSON.stringify({ query: 'partial_tool_body_marker' }),
            },
          },
        ],
      },
      finish_reason: null,
    },
  ],
});
const truncatedLegacyFunctionCall = JSON.stringify({
  id: 'fixture-legacy-length',
  object: 'chat.completion',
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: null,
        function_call: {
          name: 'click',
          arguments: '{"partial_tool_body_marker":',
        },
      },
      finish_reason: 'length',
    },
  ],
});
const legacyFunctionCallDelta =
  'data: ' +
  JSON.stringify({
    choices: [
      {
        index: 0,
        delta: {
          function_call: {
            name: 'click',
            arguments: '{"partial_tool_body_marker":',
          },
        },
        finish_reason: null,
      },
    ],
  }) +
  '\n\n';

for (const [label, reply, streams, expectedErrorCode] of [
  [
    'Chat JSON 65536 whitespace prefix then partial tool arguments',
    () =>
      new Response(sseStream([' '.repeat(65536), partialChatTool]), {
        headers: { 'content-type': 'application/json' },
      }),
    [false, true],
    'MODEL_OUTPUT_TRUNCATED',
  ],
  [
    'Chat application/json completion.chunk with partial delta.tool_calls',
    () =>
      new Response(partialJsonChunkWithToolDelta, {
        headers: { 'content-type': 'application/json' },
      }),
    [false, true],
    'VALIDATION_ERROR',
  ],
  [
    'Chat message.tool_calls plus server_error and null finish_reason',
    () =>
      new Response(chatMessageToolWithServerError, {
        headers: { 'content-type': 'application/json' },
      }),
    [false, true],
    'SERVICE_UNAVAILABLE',
  ],
  [
    'Chat legacy message.function_call truncated with length',
    () =>
      new Response(truncatedLegacyFunctionCall, {
        headers: { 'content-type': 'application/json' },
      }),
    [false, true],
    'MODEL_OUTPUT_TRUNCATED',
  ],
  [
    'Chat SSE delta.function_call followed by EOF',
    () => streamReply(legacyFunctionCallDelta),
    [true],
    'VALIDATION_ERROR',
  ],
]) {
  test(`Worker never retries ${label}`, async (t) => {
    const failures = [];
    for (const stream of streams) {
      try {
        await checkInterruptedTurn(
          t,
          makeGatewayProfile(),
          label,
          reply,
          stream,
          {
            expectedErrorCode,
            assertNoPartialOutput: true,
          },
        );
      } catch (error) {
        failures.push({ stream, message: error.message });
      }
    }
    assert.deepEqual(failures, [], label);
  });
}

async function checkInterruptedTurn(
  t,
  profile,
  label,
  reply,
  stream = true,
  expectations = {},
) {
  const stageResults = [];
  const { expectedErrorCode, assertNoPartialOutput } = expectations;
  for (const stage of ['decide', 'report']) {
    let sent = 0;
    let record;
    const gateway = createGateway({
      profiles: [profile],
      adapter: createOpenAIAdapter(
        async () => {
          sent++;
          return reply();
        },
        { stream },
      ),
      decryptKey: () => 'fixture-only',
      rateLimitRetry: { delaysMs: [0, 0] },
    });
    const h = createTaskHarness(t, {
      deferModelOutage: () => true,
      async onModel({ isReport }) {
        if (stage === 'report' && !isReport) return okDecisionRecord();
        record = await gateway.generateDecision(
          makeGatewayCallInput(profile.id),
        );
        return record;
      },
    });
    assert.equal(await h.worker.once(), true);
    stageResults.push({ stage, sent, record, h });
  }
  assert.deepEqual(
    stageResults.map(({ stage, sent }) => ({ stage, sent })),
    [
      { stage: 'decide', sent: 1 },
      { stage: 'report', sent: 1 },
    ],
    label,
  );
  for (const { stage, record, h } of stageResults) {
    assert.equal(h.events.deferOutageCalls.length, 0, label);
    assert.equal(h.events.decideCalls, 1, label);
    assert.equal(h.events.reportCalls, stage === 'report' ? 1 : 0, label);
    assert.equal(
      h.events.toolCalls.some((call) => call.name === 'click'),
      false,
      label,
    );
    assert.equal(h.events.finishes.length, 1, label);
    assert.notEqual(h.events.finishes[0]?.result.agentReport?.status, 'passed');
    if (expectedErrorCode)
      assert.equal(record.errorCode, expectedErrorCode, `${stage}: ${label}`);
    if (assertNoPartialOutput) {
      assert.equal(record.receivedContent, true, `${stage}: ${label}`);
      assert.equal(record.data, null, `${stage}: ${label}`);
      assert.equal(record.outputTokens, null, `${stage}: ${label}`);
      assert.equal(record.repairCount, 0, `${stage}: ${label}`);
      assert.doesNotMatch(
        record.rawOutput,
        /arguments|click|partial_tool_body_marker/u,
        `${stage}: ${label}`,
      );
    }
  }
  return stageResults.at(-1)?.record;
}

test('reproducer finishes interrupted decisions and reports with a non-replayable failure', async (t) => {
  for (const stage of ['decide', 'report']) {
    const h = createTaskHarness(t, {
      role: 'reproducer',
      stage: 'reproduce',
      deferModelOutage: () => true,
      onModel({ isReport }) {
        if (stage === 'report' && !isReport) return okDecisionRecord();
        return { ...timeoutRecord(), receivedContent: true };
      },
    });
    await h.worker.once();
    assert.equal(h.events.decideCalls, 1);
    assert.equal(h.events.reportCalls, stage === 'report' ? 1 : 0);
    assert.deepEqual(h.events.deferOutageCalls, []);
    assert.equal(h.events.finishes.length, 1);
    const failure = h.events.finishes[0].result.failure;
    assert.equal(failure.code, 'MODEL_TIMEOUT');
    assert.match(failure.detail, /^partial_output:/);
  }
});

test('malformed executor decisions retry from the same snapshot before dispatch and never replay an earlier click', async (t) => {
  const payloads = [];
  const h = createTaskHarness(t, {
    role: 'executor',
    onModel({ isReport, decideCall, payload, currentSnapshot }) {
      if (isReport) return okReportRecord('passed');
      payloads.push(structuredClone(payload.messages));
      if (decideCall === 1) {
        const snap = currentSnapshot();
        return okDecisionRecord(false, [
          {
            name: 'click',
            args: {
              target: {
                nodeId: 'main_btn_1',
                frameId: 'main',
                pageId: snap.pageId,
                snapshotId: snap.snapshotId,
              },
            },
          },
        ]);
      }
      if (decideCall === 2) return malformedRecord();
      return okDecisionRecord(true, []);
    },
  });
  assert.equal(await h.worker.once(), true);
  assert.equal(h.events.decideCalls, 3);
  assert.equal(h.events.reportCalls, 1);
  assert.equal(
    h.events.toolCalls.filter((call) => call.name === 'click').length,
    1,
  );
  assert.deepEqual(payloads[1], payloads[2], 'retry uses same turn/snapshot');
  assert.equal(h.events.reservations.length, h.events.totalModelCalls);
  assert.equal(h.events.finishes[0]?.result.agentReport.status, 'passed');
});

test('malformed decision exhaustion after a completed action preserves its evidence without replay', async (t) => {
  const h = createTaskHarness(t, {
    onModel({ isReport, decideCall, currentSnapshot }) {
      if (isReport) return okReportRecord('passed');
      if (decideCall === 1) {
        const snap = currentSnapshot();
        return okDecisionRecord(false, [
          {
            name: 'click',
            args: {
              target: {
                nodeId: 'main_btn_1',
                frameId: 'main',
                pageId: snap.pageId,
                snapshotId: snap.snapshotId,
              },
            },
          },
          {
            name: 'capture',
            args: { pageId: snap.pageId, reason: 'preserve evidence' },
          },
        ]);
      }
      return malformedRecord();
    },
  });
  assert.equal(await h.worker.once(), true);
  assert.equal(h.events.decideCalls, 4);
  assert.equal(h.events.reportCalls, 0);
  assert.equal(
    h.events.toolCalls.filter((call) => call.name === 'click').length,
    1,
  );
  assert.equal(
    h.events.toolCalls.filter((call) => call.name === 'capture').length,
    1,
  );
  const results = h.events.finishes[0]?.results ?? [];
  assert.ok(results.length > 0);
  assert.ok(
    results.every((result) => result.evidenceRefs.length === 1),
    'artifact evidence from completed actions is retained on final MODEL_FAILURE',
  );
  assert.equal(h.events.finishes[0]?.reasonCode, 'MODEL_FAILURE');
});

test('malformed decisions are bounded to two retries per case and run-stop semantics win', async (t) => {
  const exhausted = createTaskHarness(t, {
    onModel({ isReport }) {
      return isReport ? okReportRecord() : malformedRecord();
    },
  });
  assert.equal(await exhausted.worker.once(), true);
  assert.equal(exhausted.events.decideCalls, 3);
  assert.equal(
    exhausted.events.toolCalls.some((call) => call.name === 'click'),
    false,
  );
  assert.equal(exhausted.events.reportCalls, 0);
  assert.equal(
    exhausted.events.finishes[0]?.result.failure?.code,
    'MODEL_FAILURE',
  );
  assert.ok(
    exhausted.events.finishes.length + exhausted.events.stops.length > 0,
  );

  const controller = new AbortController();
  const cancelled = createTaskHarness(t, {
    onModel({ isReport }) {
      if (isReport) return okReportRecord();
      controller.abort();
      return malformedRecord();
    },
  });
  assert.equal(await cancelled.worker.once(controller.signal), true);
  assert.equal(cancelled.events.decideCalls, 1);
  assert.equal(
    cancelled.events.toolCalls.some((call) => call.name === 'click'),
    false,
  );
  assert.ok(
    cancelled.events.finishes.some(
      (event) => event.reasonCode === 'CANCELLED',
    ) || cancelled.events.stops.length > 0,
  );
  const budgetDenied = createTaskHarness(t, {
    onModel({ isReport, decideCall }) {
      if (isReport) return okReportRecord();
      if (decideCall === 1) return malformedRecord();
      throw new DomainError('BUDGET_EXCEEDED');
    },
  });
  assert.equal(await budgetDenied.worker.once(), true);
  assert.equal(budgetDenied.events.decideCalls, 2);
  assert.equal(
    budgetDenied.events.toolCalls.some((call) => call.name === 'click'),
    false,
  );
  assert.equal(budgetDenied.events.stops[0]?.reason, 'budget_limit');
});

test('malformed reports retry exactly once with the same captured evidence and never replay browser work', async (t) => {
  const reportInputs = [];
  const h = createTaskHarness(t, {
    onModel({ isReport, decideCall, reportCall, payload, currentSnapshot }) {
      if (!isReport) {
        if (decideCall === 1) {
          const snap = currentSnapshot();
          return okDecisionRecord(false, [
            {
              name: 'click',
              args: {
                target: {
                  nodeId: 'main_btn_1',
                  frameId: 'main',
                  pageId: snap.pageId,
                  snapshotId: snap.snapshotId,
                },
              },
            },
          ]);
        }
        return okDecisionRecord(true, []);
      }
      reportInputs.push(structuredClone(payload.messages));
      return reportCall === 1 ? malformedRecord() : okReportRecord('passed');
    },
  });
  assert.equal(await h.worker.once(), true);
  assert.equal(h.events.reportCalls, 2);
  assert.deepEqual(reportInputs[0], reportInputs[1]);
  assert.equal(
    h.events.toolCalls.filter((call) => call.name === 'click').length,
    1,
  );
  assert.equal(
    h.events.toolCalls.filter((call) => call.name === 'capture').length,
    1,
  );
  assert.equal(h.events.finishes[0]?.result.agentReport.status, 'passed');
  assert.equal(h.events.reservations.length, h.events.totalModelCalls);
});

test('truncated executor/reproducer decisions receive the same bounded pre-dispatch retry', async (t) => {
  const h = createTaskHarness(t, {
    role: 'reproducer',
    onModel({ isReport }) {
      return isReport
        ? okReportRecord()
        : {
            ...malformedRecord(),
            errorCode: 'MODEL_OUTPUT_TRUNCATED',
            validationFailureKind: undefined,
          };
    },
  });
  assert.equal(await h.worker.once(), true);
  assert.equal(h.events.decideCalls, 3);
  assert.equal(h.events.reportCalls, 0);
  assert.equal(
    h.events.toolCalls.some((call) => call.name === 'click'),
    false,
  );
  assert.equal(h.events.finishes[0]?.result.failure?.code, 'MODEL_FAILURE');
});

test('malformed reports exhaust exactly one report retry without replaying browser work', async (t) => {
  const h = createTaskHarness(t, {
    onModel({ isReport }) {
      return isReport ? malformedRecord() : okDecisionRecord(true, []);
    },
  });
  assert.equal(await h.worker.once(), true);
  assert.equal(h.events.decideCalls, 1);
  assert.equal(h.events.reportCalls, 2);
  assert.equal(
    h.events.toolCalls.filter((call) => call.name === 'capture').length,
    1,
  );
  assert.equal(h.events.finishes[0]?.result.failure?.code, 'MODEL_FAILURE');
  assert.equal(h.events.reservations.length, h.events.totalModelCalls);
});

test('oversized report output gets one report retry without replaying browser work', async (t) => {
  const h = createTaskHarness(t, {
    onModel({ isReport, reportCall }) {
      if (!isReport) return okDecisionRecord(true, []);
      return reportCall === 1
        ? {
            ...malformedRecord(),
            errorCode: 'MODEL_OUTPUT_TRUNCATED',
            validationFailureKind: undefined,
          }
        : okReportRecord();
    },
  });
  assert.equal(await h.worker.once(), true);
  assert.equal(h.events.decideCalls, 1);
  assert.equal(h.events.reportCalls, 2);
  assert.equal(
    h.events.toolCalls.filter((call) => call.name === 'capture').length,
    1,
  );
  assert.equal(h.events.finishes[0]?.result.agentReport.status, 'passed');
});

test('an ok model response rejected by the report parser gets one report-only retry', async (t) => {
  const h = createTaskHarness(t, {
    onModel({ isReport, reportCall }) {
      if (!isReport) return okDecisionRecord(true, []);
      if (reportCall === 1)
        return { ...okReportRecord('passed'), data: { unexpected: true } };
      return okReportRecord('passed');
    },
  });
  assert.equal(await h.worker.once(), true);
  assert.equal(h.events.reportCalls, 2);
  assert.equal(h.events.decideCalls, 1);
  assert.equal(h.events.finishes[0]?.result.agentReport.status, 'passed');
  assert.equal(
    h.events.toolCalls.filter((call) => call.name === 'capture').length,
    1,
  );
});

test('Worker validates transientModelRetryDelaysMs and defaults to [5000, 15000]', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p24-opts-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const base = {
    runtime: {},
    browser: { async close() {} },
    scratch,
  };
  const defaultWorker = new Worker(base);
  assert.deepEqual(defaultWorker.transientModelRetryDelaysMs, [5_000, 15_000]);
  assert.deepEqual(DEFAULT_TRANSIENT_MODEL_RETRY_DELAYS_MS, [5_000, 15_000]);

  const customInput = [10, 20];
  const customWorker = new Worker({
    ...base,
    transientModelRetryDelaysMs: customInput,
  });
  customInput.push(999);
  assert.deepEqual(customWorker.transientModelRetryDelaysMs, [10, 20]);

  const disabledWorker = new Worker({
    ...base,
    transientModelRetryDelaysMs: [],
  });
  assert.deepEqual(disabledWorker.transientModelRetryDelaysMs, []);

  for (const bad of [[-1], [60_001], [1.5], [1, 2, 3], [Number.NaN]]) {
    assert.throws(
      () => new Worker({ ...base, transientModelRetryDelaysMs: bad }),
      (error) =>
        error instanceof DomainError && error.code === 'VALIDATION_ERROR',
      `expected VALIDATION_ERROR for ${JSON.stringify(bad)}`,
    );
  }
});

test('isRetryableTransientModelRecord truth table and real OpenAI SSE gateway contract', async () => {
  // Unit truth table (all 11 classes)
  assert.equal(isRetryableTransientModelRecord(timeoutRecord()), true);
  assert.equal(
    isRetryableTransientModelRecord({
      requestResult: 'timeout',
      errorCode: 'MODEL_TIMEOUT',
      providerStatus: 504,
    }),
    false,
  );
  assert.equal(
    isRetryableTransientModelRecord({
      ...sse200UnavailableRecord(undefined, 3),
      providerFailureSource: 'upstream_error',
    }),
    true,
    'a gateway-exhausted status-less upstream error gets one worker retry',
  );
  assert.equal(
    isRetryableTransientModelRecord(sse200UnavailableRecord(200)),
    true,
  );
  for (const status of [502, 503, 504]) {
    assert.equal(
      isRetryableTransientModelRecord(sse200UnavailableRecord(status)),
      true,
      `SSE embedded status ${status}`,
    );
  }
  assert.equal(
    isRetryableTransientModelRecord(sse200RateLimitedRecord()),
    true,
  );
  assert.equal(
    isRetryableTransientModelRecord({
      requestResult: 'unavailable',
      errorCode: 'SERVICE_UNAVAILABLE',
      providerCalls: 2,
      repairCount: 1,
      rawOutput: '{"error":{"message":"overloaded during repair"}}',
      latencyMs: 500,
    }),
    true,
  );
  for (const status of [429, 502, 503, 504]) {
    assert.equal(
      isRetryableTransientModelRecord(httpGatewayRetriedRecord(status)),
      false,
      `gateway-retried HTTP ${status}`,
    );
  }
  // Slow HTTP 504/429/503 whose first attempt took >= 48s (gateway had no time left to retry)
  assert.equal(
    isRetryableTransientModelRecord({
      requestResult: 'unavailable',
      errorCode: 'SERVICE_UNAVAILABLE',
      providerStatus: 504,
      providerCalls: 1,
      repairCount: 0,
      rawOutput: 'gateway timeout',
      latencyMs: 48_000,
    }),
    false,
  );
  // HTTP 500 and 524 are excluded
  for (const status of [500, 524]) {
    assert.equal(
      isRetryableTransientModelRecord({
        requestResult: 'unavailable',
        errorCode: 'SERVICE_UNAVAILABLE',
        providerStatus: status,
        providerCalls: 1,
        repairCount: 0,
        rawOutput: '{"error":"server error"}',
        latencyMs: 500,
      }),
      false,
      `HTTP ${status}`,
    );
  }
  assert.equal(
    isRetryableTransientModelRecord(preResponseTransportErrorRecord()),
    false,
  );
  assert.equal(
    isRetryableTransientModelRecord({
      requestResult: 'unavailable',
      errorCode: 'SERVICE_UNAVAILABLE',
      providerCalls: 1,
      repairCount: 0,
      rawOutput: '',
      latencyMs: 500,
    }),
    false,
    'mid-stream disconnect with empty rawOutput',
  );
  assert.equal(
    isRetryableTransientModelRecord(circuitBlockedMockRecord()),
    false,
  );
  assert.equal(
    isRetryableTransientModelRecord({
      requestResult: 'unavailable',
      errorCode: 'SERVICE_UNAVAILABLE',
      providerStatus: 503,
    }),
    false,
    'minimal mock omitting providerCalls/rawOutput stays non-retryable',
  );
  for (const nonTransient of [
    { requestResult: 'ok', errorCode: null, providerCalls: 1, rawOutput: '{}' },
    {
      requestResult: 'repaired',
      errorCode: null,
      providerCalls: 2,
      repairCount: 1,
      rawOutput: '{}',
    },
    {
      requestResult: 'malformed',
      errorCode: 'VALIDATION_ERROR',
      providerCalls: 1,
      rawOutput: 'bad',
    },
    {
      requestResult: 'billing_required',
      errorCode: 'MODEL_BILLING_REQUIRED',
      providerStatus: 402,
      providerCalls: 1,
      rawOutput: 'billing',
    },
    {
      requestResult: 'budget_exceeded',
      errorCode: 'BUDGET_EXCEEDED',
      providerCalls: 1,
      rawOutput: 'oversized',
    },
  ]) {
    assert.equal(isRetryableTransientModelRecord(nonTransient), false);
  }

  // Real createGateway + createOpenAIAdapter({ stream: true }) contract checks
  const profile = makeGatewayProfile();
  const runGateway = async (fetchImpl, timeoutMs = 30_000) => {
    const gateway = createGateway({
      profiles: [profile],
      decryptKey: () => 'fixture-key',
      rateLimitRetry: { delaysMs: [1, 1] },
      adapter: createOpenAIAdapter(fetchImpl, { stream: true }),
    });
    return gateway.generateDecision(
      makeGatewayCallInput(profile.id, timeoutMs),
    );
  };

  // A: SSE HTTP 200 embedded SERVICE_UNAVAILABLE without numeric status
  const sseNoStatus = await runGateway(
    async () =>
      new Response(
        sseStream(['data: {"error":{"message":"upstream overloaded"}}\n\n']),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
  );
  assert.equal(sseNoStatus.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(sseNoStatus.providerCalls, 3);
  assert.equal(sseNoStatus.providerStatus, undefined);
  assert.equal(isRetryableTransientModelRecord(sseNoStatus), true);

  // B: SSE HTTP 200 embedded SERVICE_UNAVAILABLE with status 503
  const sse503 = await runGateway(
    async () =>
      new Response(
        sseStream([
          'data: {"error":{"message":"service busy","status":503}}\n\n',
        ]),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
  );
  assert.equal(sse503.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(sse503.providerCalls, 3);
  assert.equal(sse503.providerStatus, 503);
  assert.equal(isRetryableTransientModelRecord(sse503), false);

  // C: SSE HTTP 200 embedded RATE_LIMITED with status 429
  const sse429 = await runGateway(
    async () =>
      new Response(
        sseStream([
          'data: {"error":{"message":"too many requests","status":429}}\n\n',
        ]),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
  );
  assert.equal(sse429.errorCode, 'RATE_LIMITED');
  assert.equal(sse429.providerCalls, 3);
  assert.equal(sse429.providerStatus, 429);
  assert.equal(isRetryableTransientModelRecord(sse429), false);

  // D: True HTTP 503 and HTTP 429 are retried by gateway -> NOT retried by worker
  for (const status of [503, 429]) {
    const httpRecord = await runGateway(
      async () =>
        new Response(JSON.stringify({ error: { message: 'busy' } }), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
    );
    assert.equal(httpRecord.providerCalls, 3);
    assert.equal(httpRecord.providerStatus, status);
    assert.equal(
      isRetryableTransientModelRecord(httpRecord),
      false,
      `real HTTP ${status} must not be retried again by worker`,
    );
  }

  // E: Pre-response ECONNRESET is retried by gateway -> NOT retried by worker
  const resetRecord = await runGateway(async () => {
    const cause = Object.assign(new Error('socket reset'), {
      code: 'ECONNRESET',
    });
    throw Object.assign(new TypeError('fetch failed'), { cause });
  });
  assert.equal(resetRecord.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(resetRecord.providerCalls, 3);
  assert.equal(resetRecord.rawOutput, '');
  assert.equal(isRetryableTransientModelRecord(resetRecord), false);

  // F: MODEL_TIMEOUT is NOT retried by gateway -> retried by worker
  const timedOutRecord = await runGateway(async (_url, init) => {
    await new Promise((_resolve, reject) => {
      init?.signal?.addEventListener(
        'abort',
        () =>
          reject(
            Object.assign(new Error('aborted'), {
              name: 'AbortError',
            }),
          ),
        { once: true },
      );
    });
    throw new Error('unreachable');
  }, 30);
  assert.equal(timedOutRecord.errorCode, 'MODEL_TIMEOUT');
  assert.equal(timedOutRecord.providerCalls, 1);
  assert.equal(isRetryableTransientModelRecord(timedOutRecord), true);
});

test('worker respects provider completion, partial output and exhausted retries across the real gateway', async () => {
  const profile = makeGatewayProfile();
  for (const [scenario, expected, attempts] of [
    ['partial', 1, 1],
    ['503 then partial', 2, 1],
    ['partial on last attempt', 3, 1],
    ['non-retryable JSON', 1, 1],
    ['non-retryable SSE', 1, 1],
    ['persistent', 6, 2],
  ]) {
    let calls = 0;
    const responses = scenario.startsWith('non-retryable');
    const gateway = createGateway({
      profiles: [
        responses
          ? { ...profile, endpoint: `${profile.endpoint}/responses` }
          : profile,
      ],
      decryptKey: () => 'fixture-key',
      rateLimitRetry: { delaysMs: [0, 0] },
      adapter: createOpenAIAdapter(
        async () => {
          calls++;
          if (scenario.includes('partial') && calls < expected)
            return new Response('', { status: 503 });
          const error = scenario.startsWith('non-retryable')
            ? { code: 'context_length_exceeded', type: 'invalid_request_error' }
            : { message: 'overloaded' };
          if (scenario.endsWith('JSON')) return Response.json({ error });
          const frames = scenario.includes('partial')
            ? ['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n']
            : [];
          frames.push(`data: ${JSON.stringify({ error })}\n\n`);
          return new Response(sseStream(frames), {
            headers: { 'content-type': 'text/event-stream' },
          });
        },
        { stream: true },
      ),
    });
    const outcome = await runWithTransientModelRetry({
      signal: new AbortController().signal,
      delaysMs: [0, 0],
      invoke: () =>
        gateway.generateDecision(makeGatewayCallInput(profile.id, 30_000)),
    });
    assert.equal(calls, expected, scenario);
    assert.equal(outcome.attempts, attempts, scenario);
    assert.equal(
      outcome.record.receivedContent === true,
      scenario.includes('partial'),
      scenario,
    );
    if (scenario.startsWith('non-retryable'))
      assert.equal(outcome.record.errorCode, 'VALIDATION_ERROR');
  }
  assert.equal(
    isRetryableTransientModelRecord(sse200UnavailableRecord(undefined, 2)),
    false,
  );
});

function retryBudgetFixture(
  transport,
  responses = false,
  maxTokens = Infinity,
  onAccounting = () => {},
) {
  const run = makeRun(randomUUID(), randomUUID());
  const profile = {
    ...makeGatewayProfile(),
    ...(responses
      ? {
          endpoint: 'https://provider.fixture.test/v1/responses',
          responseFormat: 'json_schema',
        }
      : {}),
    id: run.effectiveConfig.models.executor.profileId,
    maxOutputTokens: 256,
  };
  const { taskId, role, contextVersion, purpose, messages, outputSchema } =
    makeGatewayCallInput(profile.id);
  const proof = {
    taskId,
    contextVersion,
    fencingToken: 1,
    leaseToken: 'lease-tok',
  };
  const reservations = [];
  const settlements = [];
  const usage = [];
  const sequence = [];
  // Exercise BoundModel's budget adapter with an in-memory coordinator and a closed breaker.
  const coordinator = {
    async tx(work) {
      return work({
        async query(sql, params) {
          if (sql.includes('FROM model_profile_versions'))
            return { rows: [{ document: profile }] };
          if (sql.startsWith("UPDATE model_requests SET status='unknown'")) {
            usage.push({
              requestId: params[0],
              status: 'unknown',
              ...JSON.parse(params[1]),
            });
          }
          if (sql.startsWith('UPDATE model_requests SET status=$4')) {
            onAccounting('diagnostic');
            usage.push({
              requestId: params[0],
              status: params[3],
              ...JSON.parse(params[1]),
            });
          }
          return { rows: [] };
        },
      });
    },
    async validateLease() {
      return { job: { id: taskId, run_id: run.id, role }, run };
    },
    async reserve(_client, _scope, _proof, kind, amount, requestId) {
      const reservation = { id: randomUUID(), requestId, amount };
      reservations.push(reservation);
      sequence.push(`reserve:${kind}`);
      if (amount.totalTokens > maxTokens)
        throw new StorageError('BUDGET_EXCEEDED');
      return reservation;
    },
    async settle(_scope, _proof, id, amount, source) {
      settlements.push({ id, amount, source });
      sequence.push('settle');
      if (source !== 'unknown') onAccounting('settlement');
    },
  };
  const scope = { projectId: run.projectId, workerId: 'retry-worker' };
  const options = {
    profile: async () => profile,
    decryptKey: () => 'fixture-key',
    adapter: createOpenAIAdapter(
      async (url, init) => {
        sequence.push('send');
        return transport(url, init);
      },
      { stream: true },
    ),
  };
  const model = new BoundModel(coordinator, scope, options);
  const runtime = new RuntimeClient(coordinator, scope, {}, options);
  return {
    invokeRuntime: (_attempt, signal) =>
      runtime.model(
        proof,
        role,
        { purpose, messages, outputSchema },
        undefined,
        signal,
      ),
    profile,
    reservations,
    settlements,
    usage,
    sequence,
    invoke: (_attempt, signal, schema = outputSchema) =>
      model.call(
        proof,
        role,
        { purpose, messages, outputSchema: schema },
        undefined,
        signal,
      ),
  };
}

test('Responses reserves expanded schema and streaming fields before sending, then settles unreported input at the same estimate', async () => {
  const schema = {
    type: 'object',
    $defs: { large: { type: 'string', description: 'x'.repeat(1024) } },
    properties: Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [
        `prop${i}`,
        { $ref: '#/$defs/large' },
      ]),
    ),
  };
  const signal = new AbortController().signal;
  let sent = 0;
  let wire;
  const transport = async (_url, init) => {
    sent++;
    wire = init.body;
    return Response.json({
      object: 'response',
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '{}' }],
        },
      ],
    });
  };
  const denied = retryBudgetFixture(transport, true, 3000);
  await assert.rejects(denied.invoke(0, signal, schema), {
    code: 'BUDGET_EXCEEDED',
  });
  assert.equal(sent, 0);
  assert.deepEqual(denied.sequence, ['reserve:model']);
  const accepted = retryBudgetFixture(transport, true);
  const record = await accepted.invoke(0, signal, schema);
  assert.equal(record.requestResult, 'ok');
  assert.equal(sent, 1);
  assert.equal(JSON.parse(wire).stream, true);
  const estimate = Math.ceil(wire.length / 4);
  assert.ok(estimate > 3000);
  assert.equal(record.inputTokens, estimate);
  assert.equal(accepted.usage[0].inputTokens, estimate);
  assert.equal(
    accepted.reservations[0].amount.totalTokens,
    estimate + accepted.profile.maxOutputTokens,
  );
  assert.deepEqual(
    denied.reservations[0].amount,
    accepted.reservations[0].amount,
  );
  assert.equal(
    accepted.settlements[0].amount.totalTokens,
    estimate + accepted.usage[0].outputTokens,
  );
});

function mockGatewayTimers(t) {
  // The gateway imports setTimeout by name from node:timers/promises.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
}

for (const fault of ['settlement', 'diagnostic']) {
  test(`partial tool output survives a ${fault} failure across the retry deadline`, async (t) => {
    mockGatewayTimers(t);
    for (const interrupted of [true, false]) {
      const fixture = retryBudgetFixture(
        async () =>
          streamReply(
            (interrupted
              ? 'data: {"type":"response.function_call_arguments.delta","delta":"partial-fixture-text"}\n\n'
              : '') + 'data: {"type":"error","status":400}\n\n',
          ),
        true,
        Infinity,
        (stage) => {
          if (stage !== fault) return;
          t.mock.timers.tick(1001);
          throw new StorageError('SERVICE_UNAVAILABLE');
        },
      );
      const first = { ...timeoutRecord(), latencyMs: 1 };
      const outcome = await runWithTransientModelRetry({
        signal: new AbortController().signal,
        delaysMs: [0, 0],
        windowMs: 1000,
        callTimeoutMs: 1,
        sleep: async () => {},
        now: () => 0,
        invoke: (attempt, signal) =>
          attempt === 0
            ? Promise.resolve(first)
            : fixture.invokeRuntime(attempt, signal),
      });
      assert.equal(outcome.attempts, 2);
      assert.equal(outcome.record.errorCode, first.errorCode);
      assert.equal(
        failureOutcome(outcome.record),
        interrupted ? 'partial_output' : 'timeout',
      );
      assert.equal(
        isRetryableTransientModelRecord(outcome.record),
        !interrupted,
      );
      assert.equal(first.receivedContent, undefined);
      assert.equal(fixture.reservations.length, 1);
      assert.equal(
        fixture.sequence.filter((item) => item === 'send').length,
        1,
      );
      assert.equal(fixture.settlements.at(-1).source, 'unknown');
      assert.equal(fixture.usage.length, 1);
      assert.equal(fixture.usage[0].retryableTransport, false);
      assert.doesNotMatch(
        JSON.stringify(fixture.usage),
        /partial-fixture-text/,
      );
    }
  });
}

for (const route of ['invoke', 'invokeRuntime']) {
  test(`retry window retains partial Responses output through ${route} and respects external cancellation`, async (t) => {
    mockGatewayTimers(t);
    for (const external of [false, true]) {
      const task = new AbortController();
      const first = { ...timeoutRecord(), latencyMs: 1 };
      let cancelled = false;
      const fixture = retryBudgetFixture(
        async () =>
          streamReply(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  encoder.encode(
                    'data: {"type":"response.function_call_arguments.delta","delta":"partial-fixture-text"}\n\n',
                  ),
                );
              },
              cancel() {
                cancelled = true;
              },
            }),
          ),
        true,
      );
      const pending = runWithTransientModelRetry({
        signal: task.signal,
        delaysMs: [0, 0],
        windowMs: 1000,
        callTimeoutMs: 1,
        sleep: async () => {},
        now: () => 0,
        invoke: (attempt, signal) =>
          attempt === 0
            ? Promise.resolve(first)
            : fixture[route](attempt, signal),
      });
      await new Promise(setImmediate);
      assert.equal(fixture.reservations.length, 1);
      if (external) task.abort();
      else t.mock.timers.tick(1000);
      if (external) {
        await assert.rejects(pending, { code: 'CANCELLED' });
      } else {
        const outcome = await pending;
        assert.equal(outcome.attempts, 2);
        assert.equal(outcome.record.errorCode, first.errorCode);
        assert.equal(outcome.record.receivedContent, true);
        assert.equal(failureOutcome(outcome.record), 'partial_output');
        assert.equal(isRetryableTransientModelRecord(outcome.record), false);
        assert.equal(first.receivedContent, undefined);
      }
      assert.equal(cancelled, true);
      assert.deepEqual(fixture.sequence, ['reserve:model', 'send', 'settle']);
      assert.doesNotMatch(
        JSON.stringify(fixture.usage),
        /partial-fixture-text/,
      );
    }
  });
}

for (const failure of [
  'provider timeout',
  'deadline',
  '503 then partial then upstream error',
])
  test(`Responses tool output prevents Worker replay through BoundModel on ${failure}`, async (t) => {
    mockGatewayTimers(t);
    const mixed = failure.startsWith('503');
    let calls = 0;
    let cancelled = false;
    const fixture = retryBudgetFixture(async () => {
      calls++;
      if (mixed && calls === 1) return new Response('', { status: 503 });
      const frame =
        'data: {"type":"response.function_call_arguments.delta","delta":"partial-tool-content"}\n\n';
      const stream = mixed
        ? sseStream([frame, 'data: {"type":"error","code":"server_error"}\n\n'])
        : new ReadableStream({
            start(c) {
              c.enqueue(encoder.encode(frame));
            },
            pull() {
              if (failure === 'provider timeout')
                throw Object.assign(new Error('deadline'), {
                  code: 'UND_ERR_BODY_TIMEOUT',
                });
            },
            cancel() {
              cancelled = true;
            },
          });
      return new Response(stream, {
        headers: { 'content-type': 'text/event-stream' },
      });
    }, true);
    const pending = runWithTransientModelRetry({
      signal: new AbortController().signal,
      delaysMs: [0, 0],
      invoke: fixture.invoke,
    });
    await new Promise(setImmediate);
    if (mixed) t.mock.timers.tick(2000);
    if (failure === 'deadline') t.mock.timers.tick(60_000);
    const outcome = await pending;
    const expected = mixed ? 2 : 1;
    assert.equal(outcome.attempts, 1);
    assert.equal(calls, expected);
    assert.equal(outcome.record.providerCalls, expected);
    assert.equal(outcome.record.receivedContent, true);
    assert.equal(
      outcome.record.errorCode,
      mixed ? 'SERVICE_UNAVAILABLE' : 'MODEL_TIMEOUT',
    );
    assert.equal(outcome.record.data, null);
    assert.equal(isRetryableTransientModelRecord(outcome.record), false);
    assert.deepEqual(
      fixture.sequence,
      Array(expected).fill(['reserve:model', 'send', 'settle']).flat(),
    );
    assert.equal(fixture.usage.length, expected);
    assert.equal(fixture.usage.at(-1).status, mixed ? 'settled' : 'unknown');
    assert.doesNotMatch(
      JSON.stringify([fixture.usage, outcome.record]),
      /partial-tool-content/,
    );
    if (failure === 'deadline') assert.equal(cancelled, true);
  });

test('two exhausted BoundModel calls reserve and settle all six gateway sends independently', async (t) => {
  const { profile, reservations, settlements, usage, sequence, invoke } =
    retryBudgetFixture(
      async () =>
        new Response(
          sseStream(['data: {"error":{"message":"overloaded"}}\n\n']),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );
  const records = [];
  mockGatewayTimers(t);
  const pending = runWithTransientModelRetry({
    signal: new AbortController().signal,
    delaysMs: [0, 0],
    async invoke(attempt, signal) {
      const record = await invoke(attempt, signal);
      records.push(record);
      return record;
    },
  });
  // Let each SSE response settle before advancing the gateway backoff.
  for (const ms of [2_000, 4_000, 2_000, 4_000]) {
    await new Promise(setImmediate);
    t.mock.timers.tick(ms);
  }
  const outcome = await pending;
  assert.equal(outcome.status, 'record');
  assert.equal(outcome.attempts, 2);
  assert.equal(outcome.record, records[1]);
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.equal(record.errorCode, 'SERVICE_UNAVAILABLE');
    assert.equal(record.providerFailureSource, 'upstream_error');
    assert.equal(record.providerStatus, undefined);
    assert.equal(record.providerRetriesExhausted, true);
    assert.equal(record.providerCalls, 3);
    assert.equal(record.requests, 3);
    assert.equal(record.usageSource, 'estimated');
    assert.ok(record.inputTokens > 0);
    assert.equal(record.outputTokens, null);
  }
  assert.deepEqual(
    sequence,
    Array(6).fill(['reserve:model', 'send', 'settle']).flat(),
  );
  assert.equal(new Set(reservations.map((r) => r.requestId)).size, 6);
  assert.equal(new Set(settlements.map((s) => s.id)).size, 6);
  assert.equal(usage.length, 6);
  for (const [i, { id, requestId, amount }] of reservations.entries()) {
    const diagnostic = usage[i];
    assert.equal(diagnostic.requestId, requestId);
    assert.equal(diagnostic.status, 'settled');
    assert.equal(diagnostic.httpStatus, 200);
    assert.equal(diagnostic.providerFailureSource, 'upstream_error');
    assert.equal(diagnostic.usageSource, 'estimated');
    assert.ok(diagnostic.inputTokens > 0);
    assert.equal(diagnostic.outputTokens, null);
    assert.deepEqual(amount, {
      modelCalls: 1,
      totalTokens: diagnostic.inputTokens + profile.maxOutputTokens,
    });
    assert.deepEqual(settlements[i], {
      id,
      amount: { modelCalls: 1, totalTokens: diagnostic.inputTokens },
      source: 'estimated',
    });
  }
});

test('gateway-exhausted status-less upstream errors get exactly one additional model-call retry', async () => {
  let calls = 0;
  const signal = new AbortController().signal;
  const result = await runWithTransientModelRetry({
    signal,
    delaysMs: [0, 0],
    invoke: async () => {
      calls++;
      return sse200UnavailableRecord(undefined, 3);
    },
    sleep: async () => {},
  });
  assert.equal(calls, 2);
  assert.equal(result.attempts, 2);
  assert.equal(result.status, 'record');
  assert.equal(result.record.errorCode, 'SERVICE_UNAVAILABLE');
});

test('gateway exhaustion after an ordinary transient failure cannot extend the original retry schedule', async () => {
  const records = [
    sse200UnavailableRecord(),
    sse200UnavailableRecord(undefined, 3),
    timeoutRecord(),
  ];
  for (const delaysMs of [[5_000], [5_000, 15_000]]) {
    const waits = [];
    let calls = 0;
    const outcome = await runWithTransientModelRetry({
      signal: new AbortController().signal,
      delaysMs,
      invoke: async () => records[calls++],
      sleep: async (ms) => waits.push(ms),
    });
    assert.deepEqual(waits, delaysMs);
    assert.equal(calls, delaysMs.length + 1);
    assert.equal(outcome.attempts, calls);
    assert.equal(outcome.status, 'record');
    assert.equal(outcome.record, records[calls - 1]);
  }
});

for (const [label, next, keepProviderFailure] of [
  ['timeout', timeoutRecord(), false],
  ['embedded 429', sse200RateLimitedRecord(), false],
  ['HTTP 429', httpGatewayRetriedRecord(429), false],
  ['breaker refusal on decision', circuitBlockedMockRecord(), false],
  ['breaker refusal on report', circuitBlockedMockRecord(), true],
]) {
  test(`gateway exhaustion followed by ${label} never schedules a third model call`, async () => {
    const first = sse200UnavailableRecord(undefined, 3);
    const waits = [];
    let calls = 0;
    const outcome = await runWithTransientModelRetry({
      signal: new AbortController().signal,
      keepProviderFailure,
      invoke: async () => (++calls === 1 ? first : next),
      sleep: async (ms) => waits.push(ms),
    });
    assert.deepEqual(waits, [5_000]);
    assert.equal(calls, 2);
    assert.equal(outcome.attempts, 2);
    assert.equal(outcome.status, 'record');
    assert.equal(outcome.record, keepProviderFailure ? first : next);
  });
}

test('first MODEL_TIMEOUT retries and succeeds across executor, explorer, and reproducer (decide and report)', async (t) => {
  // 1. executor decide
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      onModel({ isReport, decideCall }) {
        if (!isReport && decideCall === 1) return timeoutRecord();
        return isReport ? okReportRecord('passed') : okDecisionRecord(true, []);
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 2);
    assert.equal(h.events.reportCalls, 1);
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.finishes[0].result.agentReport.status, 'passed');
    assert.equal(h.events.stops.length, 0);
  }

  // 2. executor report
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      onModel({ isReport, reportCall }) {
        if (isReport && reportCall === 1) return timeoutRecord();
        return isReport ? okReportRecord('passed') : okDecisionRecord(true, []);
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 1);
    assert.equal(h.events.reportCalls, 2);
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.finishes[0].result.agentReport.status, 'passed');
    assert.equal(h.events.stops.length, 0);
  }

  // 3. explorer decide
  {
    const h = createTaskHarness(t, {
      role: 'explorer',
      stage: 'explore',
      onModel({ decideCall }) {
        if (decideCall === 1) return timeoutRecord();
        return okDecisionRecord(true, []);
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 2);
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.finishes[0].result.stage, 'explore');
    assert.equal(h.events.stops.length, 0);
  }

  // 4. reproducer decide + report
  {
    const h = createTaskHarness(t, {
      role: 'reproducer',
      onModel({ isReport, decideCall, reportCall }) {
        if (!isReport && decideCall === 1) return timeoutRecord();
        if (isReport && reportCall === 1) return timeoutRecord();
        return isReport
          ? okReportRecord('issue_found')
          : okDecisionRecord(true, []);
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 2);
    assert.equal(h.events.reportCalls, 2);
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.finishes[0].result.agentReport.status, 'issue_found');
    assert.equal(h.events.stops.length, 0);
  }
});

test('SSE 200 embedded SERVICE_UNAVAILABLE and RATE_LIMITED retry and succeed; gateway-retried HTTP 503/429 and ECONNRESET are not retried again and end only the case', async (t) => {
  for (const [label, makeFailure] of [
    [
      'SSE 200 SERVICE_UNAVAILABLE (no status)',
      () => sse200UnavailableRecord(),
    ],
    [
      'SSE 200 SERVICE_UNAVAILABLE (embedded 503)',
      () => sse200UnavailableRecord(503),
    ],
    ['SSE 200 RATE_LIMITED (embedded 429)', () => sse200RateLimitedRecord()],
  ]) {
    const h = createTaskHarness(t, {
      role: 'executor',
      onModel({ isReport, decideCall, reportCall }) {
        if (!isReport && decideCall === 1) return makeFailure();
        if (isReport && reportCall === 1) return makeFailure();
        return isReport ? okReportRecord('passed') : okDecisionRecord(true, []);
      },
    });
    assert.equal(await h.worker.once(), true, label);
    assert.equal(h.events.decideCalls, 2, `${label}: decide retried once`);
    assert.equal(h.events.reportCalls, 2, `${label}: report retried once`);
    assert.equal(h.events.finishes.length, 1, label);
    assert.equal(
      h.events.finishes[0].result.agentReport.status,
      'passed',
      label,
    );
  }

  // Gateway-retried HTTP 503, HTTP 429, and pre-response transport errors MUST NOT retry again
  for (const [label, failure, expectedCode] of [
    [
      'HTTP 503 (providerCalls=3)',
      httpGatewayRetriedRecord(503),
      'SERVICE_UNAVAILABLE',
    ],
    [
      'HTTP 429 (providerCalls=3)',
      httpGatewayRetriedRecord(429),
      'RATE_LIMITED',
    ],
    [
      'pre-response ECONNRESET (providerCalls=3, empty rawOutput)',
      preResponseTransportErrorRecord(),
      'SERVICE_UNAVAILABLE',
    ],
  ]) {
    const h = createTaskHarness(t, {
      role: 'executor',
      onModel() {
        return failure;
      },
    });
    assert.equal(await h.worker.once(), true, label);
    assert.equal(
      h.events.decideCalls,
      1,
      `${label}: worker must not retry gateway-retried failure`,
    );
    assert.equal(h.events.stops.length, 0, label);
    assert.equal(h.events.finishes.length, 1, label);
    const finish = h.events.finishes[0];
    assert.equal(finish.result.agentReport.status, 'inconclusive', label);
    assert.equal(finish.reasonCode, expectedCode, label);
    assert.deepEqual(
      finish.results.map((item) => item.result),
      ['not_evaluated'],
      label,
    );
  }
});

test('retry exhaustion is an inconclusive case result, not a run-level model failure', async (t) => {
  // A timeout is retried once, then finishes only this case as inconclusive.
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      onModel() {
        return timeoutRecord();
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 2);
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.stops.length, 0);
    const finish = h.events.finishes[0];
    assert.equal(finish.result.agentReport.status, 'inconclusive');
    assert.equal(finish.reasonCode, 'MODEL_TIMEOUT');
    assert.match(finish.result.agentReport.gaps[0], /已重试 1 次/);
    assert.deepEqual(
      finish.results.map((item) => item.result),
      ['not_evaluated'],
    );
  }

  // After a completed write and screenshot capture, model exhaustion finishes
  // from the existing evidence without replaying either browser action.
  {
    let clickCount = 0;
    const h = createTaskHarness(t, {
      role: 'executor',
      writeKind: 'save',
      onModel({ decideCall, currentSnapshot }) {
        if (decideCall === 1) {
          const snap = currentSnapshot();
          return okDecisionRecord(false, [
            {
              name: 'click',
              args: {
                target: {
                  nodeId: 'main_btn_1',
                  frameId: 'main',
                  pageId: snap.pageId,
                  snapshotId: snap.snapshotId,
                },
              },
            },
          ]);
        }
        if (decideCall === 2) {
          const snap = currentSnapshot();
          return okDecisionRecord(false, [
            {
              name: 'capture',
              args: { pageId: snap.pageId, reason: 'Keep case evidence' },
            },
          ]);
        }
        return sse200UnavailableRecord();
      },
    });
    const createSession = h.browser.createSession;
    h.browser.createSession = async () => {
      const session = await createSession();
      const executeTool = session.executeTool;
      session.executeTool = async (call, options) => {
        if (call.name === 'click') {
          clickCount++;
          options.onWritePhase?.('pre_dispatch');
          options.onWritePhase?.('dispatching');
          options.onWriteEvidence?.({ mutationObserved: true });
        }
        return executeTool(call, options);
      };
      return session;
    };
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 5);
    assert.equal(clickCount, 1);
    assert.equal(
      h.events.toolCalls.filter((call) => call.name === 'click').length,
      1,
    );
    assert.equal(
      h.events.toolCalls.filter((call) => call.name === 'capture').length,
      1,
    );
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.finishes[0].reasonCode, 'SERVICE_UNAVAILABLE');
    assert.equal(
      h.events.finishes[0].result.agentReport.status,
      'inconclusive',
    );
    assert.deepEqual(
      h.events.finishes[0].results.map((item) => item.result),
      ['not_evaluated'],
    );
    assert.equal(h.events.finishes[0].results[0].evidenceRefs.length, 1);
    assert.equal(h.events.stops.length, 0);
  }

  // SERVICE_UNAVAILABLE allows two retries. No report call is made after a
  // decision failure, and the original model reason is persisted.
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      onModel() {
        return sse200UnavailableRecord();
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 3);
    assert.equal(h.events.reportCalls, 0);
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.stops.length, 0);
    assert.equal(
      h.events.finishes[0].result.agentReport.status,
      'inconclusive',
    );
    assert.equal(h.events.finishes[0].reasonCode, 'SERVICE_UNAVAILABLE');
    assert.match(
      h.events.finishes[0].result.agentReport.gaps[0],
      /已重试 2 次/,
    );
    assert.deepEqual(
      h.events.finishes[0].results.map((item) => item.result),
      ['not_evaluated'],
    );
  }

  // Report exhaustion follows the same case-local inconclusive path and keeps
  // the captured screenshot/evidence ref and not_evaluated criterion.
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      onModel({ isReport }) {
        return isReport ? timeoutRecord() : okDecisionRecord(true, []);
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 1);
    assert.equal(h.events.reportCalls, 2);
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.stops.length, 0);
    assert.equal(
      h.events.finishes[0].result.agentReport.status,
      'inconclusive',
    );
    assert.equal(h.events.finishes[0].reasonCode, 'MODEL_TIMEOUT');
    assert.match(
      h.events.finishes[0].result.agentReport.gaps[0],
      /已重试 1 次/,
    );
    assert.deepEqual(
      h.events.finishes[0].results.map((item) => item.result),
      ['not_evaluated'],
    );
    assert.ok(h.events.finishes[0].results[0].evidenceRefs.length > 0);
  }

  // RATE_LIMITED exhaustion keeps the same reason/count semantics in both
  // decision and report phases.
  for (const phase of ['decision', 'report']) {
    const h = createTaskHarness(t, {
      role: 'executor',
      onModel({ isReport }) {
        if (phase === 'report' && !isReport) return okDecisionRecord(true, []);
        return sse200RateLimitedRecord();
      },
    });
    assert.equal(await h.worker.once(), true, phase);
    assert.equal(h.events.finishes.length, 1, phase);
    assert.equal(h.events.stops.length, 0, phase);
    assert.equal(h.events.finishes[0].reasonCode, 'RATE_LIMITED', phase);
    assert.equal(
      h.events.finishes[0].result.agentReport.status,
      'inconclusive',
      phase,
    );
    assert.match(
      h.events.finishes[0].result.agentReport.gaps[0],
      /已重试 2 次/,
      phase,
    );
    assert.deepEqual(
      h.events.finishes[0].results.map((item) => item.result),
      ['not_evaluated'],
      phase,
    );
    assert.equal(h.events.decideCalls, phase === 'decision' ? 3 : 1, phase);
    assert.equal(h.events.reportCalls, phase === 'report' ? 3 : 0, phase);
  }

  // If the breaker opens after actions, circuit-refused retry attempts still
  // finish the current case as inconclusive rather than escaping as model_failure.
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      onModel({ decideCall, currentSnapshot }) {
        if (decideCall === 1 || decideCall === 2) {
          const snap = currentSnapshot();
          return okDecisionRecord(false, [
            decideCall === 1
              ? {
                  name: 'click',
                  args: {
                    target: {
                      nodeId: 'main_btn_1',
                      frameId: 'main',
                      pageId: snap.pageId,
                      snapshotId: snap.snapshotId,
                    },
                  },
                }
              : {
                  name: 'capture',
                  args: { pageId: snap.pageId, reason: 'Keep evidence' },
                },
          ]);
        }
        if (decideCall === 3) return sse200UnavailableRecord();
        return circuitBlockedMockRecord();
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 5);
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.stops.length, 0);
    assert.equal(h.events.finishes[0].reasonCode, 'SERVICE_UNAVAILABLE');
    assert.match(
      h.events.finishes[0].result.agentReport.gaps[0],
      /已重试 2 次/,
    );
    assert.deepEqual(
      h.events.finishes[0].results.map((item) => item.result),
      ['not_evaluated'],
    );
    assert.equal(h.events.finishes[0].results[0].evidenceRefs.length, 1);
    assert.equal(
      h.events.toolCalls.filter((call) => call.name === 'click').length,
      1,
    );
    assert.equal(
      h.events.toolCalls.filter((call) => call.name === 'capture').length,
      1,
    );
  }

  // A report that starts while the breaker is already open has no provider
  // failure to preserve; exhausted circuit refusals still become inconclusive.
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      onModel({ isReport, decideCall, currentSnapshot }) {
        if (!isReport && decideCall === 1) {
          const snap = currentSnapshot();
          return okDecisionRecord(false, [
            {
              name: 'click',
              args: {
                target: {
                  nodeId: 'main_btn_1',
                  frameId: 'main',
                  pageId: snap.pageId,
                  snapshotId: snap.snapshotId,
                },
              },
            },
          ]);
        }
        if (!isReport) return okDecisionRecord(true, []);
        return circuitBlockedMockRecord();
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.reportCalls, 3);
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.stops.length, 0);
    assert.equal(h.events.finishes[0].reasonCode, 'SERVICE_UNAVAILABLE');
    assert.match(
      h.events.finishes[0].result.agentReport.gaps[0],
      /已重试 2 次/,
    );
    assert.deepEqual(
      h.events.finishes[0].results.map((item) => item.result),
      ['not_evaluated'],
    );
    assert.equal(h.events.finishes[0].results[0].evidenceRefs.length, 1);
    assert.equal(
      h.events.toolCalls.filter((call) => call.name === 'click').length,
      1,
    );
  }

  // Two cases in the same run: one outage exhaustion must not terminate the
  // run or prevent the next case from completing normally.
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      additionalCases: (projectId, runId) => {
        const second = makeCaseDefinition(projectId, runId, randomUUID());
        second.criteria[0].id = 'c_2';
        return [second];
      },
      onModel({ proof, isReport }) {
        if (proof.taskId === h.taskId)
          return isReport
            ? okReportRecord('passed')
            : sse200UnavailableRecord();
        if (isReport) {
          const report = okReportRecord('passed');
          report.data.criteria[0].criterionId = 'c_2';
          return report;
        }
        return okDecisionRecord(true, []);
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.finishes[0].reasonCode, 'SERVICE_UNAVAILABLE');
    assert.equal(
      h.events.finishes[0].result.agentReport.status,
      'inconclusive',
    );
    assert.deepEqual(
      h.events.finishes[0].results.map((item) => item.result),
      ['not_evaluated'],
    );
    assert.equal(h.events.stops.length, 0);
    assert.equal(h.run.terminationReason, null);

    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.finishes.length, 2);
    assert.equal(h.events.finishes[1].result.agentReport.status, 'passed');
    assert.equal(h.events.finishes[1].results[0].result, 'passed');
    assert.equal(h.events.stops.length, 0);
    assert.equal(h.run.terminationReason, null);
  }
});

test('P51: an inconclusive fallback reports entered test-data names and leaves cleanup status unknown', async (t) => {
  let dataName = '';
  const h = createTaskHarness(t, {
    role: 'executor',
    writeKind: 'save',
    includeNameField: true,
    onModel({ isReport, decideCall, currentSnapshot }) {
      if (isReport) return okReportRecord('passed');
      const snap = currentSnapshot();
      if (decideCall === 1)
        return okDecisionRecord(false, [
          {
            name: 'type_text',
            args: {
              target: {
                nodeId: 'main_input_1',
                frameId: 'main',
                pageId: snap.pageId,
                snapshotId: snap.snapshotId,
              },
              text: dataName,
            },
          },
        ]);
      if (decideCall === 2)
        return okDecisionRecord(false, [
          {
            name: 'click',
            args: {
              target: {
                nodeId: 'main_btn_1',
                frameId: 'main',
                pageId: snap.pageId,
                snapshotId: snap.snapshotId,
              },
            },
          },
        ]);
      return sse200UnavailableRecord();
    },
  });
  dataName = `${testDataNamePrefixForCase(h.definition.id)}任务验证`;
  const createSession = h.browser.createSession;
  h.browser.createSession = async () => {
    const session = await createSession();
    const executeTool = session.executeTool;
    session.executeTool = async (call, options) => {
      if (call.name === 'click') {
        options.onWritePhase?.('pre_dispatch');
        options.onWritePhase?.('dispatching');
        options.onWriteEvidence?.({ mutationObserved: true });
      }
      return executeTool(call, options);
    };
    return session;
  };

  assert.equal(await h.worker.once(), true);
  assert.equal(h.events.decideCalls, 5);
  assert.equal(h.events.reportCalls, 0);
  assert.equal(
    h.events.toolCalls.filter((call) => call.name === 'type_text').length,
    1,
  );
  assert.equal(
    h.events.toolCalls.filter((call) => call.name === 'click').length,
    1,
  );
  assert.equal(h.events.finishes.length, 1);
  const finish = h.events.finishes[0];
  assert.equal(finish.reasonCode, 'SERVICE_UNAVAILABLE');
  assert.equal(finish.result.agentReport.status, 'inconclusive');
  assert.ok(
    finish.result.agentReport.gaps.some((gap) => gap.includes(dataName)),
  );
  assert.ok(
    finish.result.agentReport.gaps.some((gap) =>
      gap.includes('清理复查状态未知'),
    ),
  );
  assert.deepEqual(
    finish.results.map((item) => item.result),
    ['not_evaluated'],
  );
  assert.equal(h.events.stops.length, 0);
});

test('P10: an open breaker defers untouched work; executor report retries locally and exhausted errors finish inconclusive; post-action calls do not replay actions', async (t) => {
  // 1. Already open breaker (providerCalls: 0) on decide -> deferred, single call
  {
    const startedAt = Date.now();
    const h = createTaskHarness(t, {
      role: 'executor',
      delaysMs: [5_000, 15_000],
      deferModelOutage: () => true,
      onModel({ isReport }) {
        if (!isReport) return circuitBlockedMockRecord();
        return okReportRecord('passed');
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.ok(Date.now() - startedAt < 1000, 'decide: must not sleep');
    assert.equal(h.events.decideCalls, 1, 'decide: single model call only');
    assert.equal(h.events.deferOutageCalls.length, 1);
    assert.equal(h.events.deferOutageCalls[0].code, 'SERVICE_UNAVAILABLE');
    assert.equal(h.events.finishes.length, 0);
    assert.equal(h.events.stops.length, 0);
  }

  // 2. A breaker-open report retries the exact frozen report input locally;
  //    because it failed only at report stage, no earlier browser action exists.
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      delaysMs: [0, 0],
      deferModelOutage: () => true,
      onModel({ isReport }) {
        return isReport
          ? circuitBlockedMockRecord()
          : okDecisionRecord(true, []);
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.reportCalls, 3);
    assert.equal(h.events.deferOutageCalls.length, 1);
    assert.equal(h.events.stops.length, 0);
    assert.equal(h.events.finishes.length, 0);
  }

  // 3. First SSE 200 SERVICE_UNAVAILABLE on decide trips the breaker ->
  //    deferred before any sleep, no 2nd call
  {
    const startedAt = Date.now();
    const h = createTaskHarness(t, {
      role: 'executor',
      delaysMs: [5_000, 15_000],
      deferModelOutage: () => true,
      onModel({ isReport }) {
        if (!isReport) return sse200UnavailableRecord();
        return okReportRecord('passed');
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.ok(
      Date.now() - startedAt < 1000,
      'decide: must defer without sleep',
    );
    assert.equal(h.events.decideCalls, 1);
    assert.equal(h.events.deferOutageCalls.length, 1);
    assert.equal(h.events.finishes.length, 0);
    assert.equal(h.events.stops.length, 0);
  }

  // 4. Another worker opens the breaker during the decide back-off -> the 2nd
  //    attempt is refused before sending -> deferred without a 2nd sleep
  {
    let breakerOpen = false;
    const h = createTaskHarness(t, {
      role: 'executor',
      delaysMs: [5, 15_000],
      deferModelOutage: () => breakerOpen,
      onModel({ isReport, decideCall }) {
        if (isReport) return okReportRecord('passed');
        if (decideCall === 1) return sse200UnavailableRecord();
        breakerOpen = true;
        return circuitBlockedMockRecord();
      },
    });
    const startedAt = Date.now();
    assert.equal(await h.worker.once(), true);
    assert.ok(Date.now() - startedAt < 1000, 'must skip the 15s 2nd sleep');
    assert.equal(h.events.decideCalls, 2);
    assert.equal(h.events.deferOutageCalls.length, 2);
    assert.equal(h.events.finishes.length, 0);
    assert.equal(h.events.stops.length, 0);
  }

  // 5. Exhausted transient report failures either enter the bounded confirmed
  //    outage wait before any action, or finish only the case as inconclusive.
  for (const [label, firstFailure, expectedCode, expectedCalls] of [
    [
      'SSE 200 SERVICE_UNAVAILABLE',
      sse200UnavailableRecord,
      'SERVICE_UNAVAILABLE',
      3,
    ],
    ['MODEL_TIMEOUT', timeoutRecord, 'MODEL_TIMEOUT', 2],
  ]) {
    const h = createTaskHarness(t, {
      role: 'executor',
      delaysMs: [0, 0],
      deferModelOutage: () => true,
      onModel({ isReport, reportCall }) {
        if (!isReport) return okDecisionRecord(true, []);
        return reportCall === 1 ? firstFailure() : circuitBlockedMockRecord();
      },
    });
    assert.equal(await h.worker.once(), true, label);
    assert.equal(h.events.reportCalls, expectedCalls, label);
    assert.equal(
      h.events.deferOutageCalls.length,
      expectedCode === 'SERVICE_UNAVAILABLE' ? 1 : 0,
      `${label}: outage deferral policy`,
    );
    if (expectedCode === 'SERVICE_UNAVAILABLE') {
      assert.equal(h.events.stops.length, 0, label);
      assert.equal(h.events.finishes.length, 0, label);
    } else {
      assert.equal(h.events.stops.length, 0, label);
      assert.equal(h.events.finishes.length, 1, label);
      assert.equal(
        h.events.finishes[0].result.agentReport.status,
        'inconclusive',
        label,
      );
      assert.equal(h.events.finishes[0].reasonCode, expectedCode, label);
      assert.deepEqual(
        h.events.finishes[0].results.map((item) => item.result),
        ['not_evaluated'],
        label,
      );
    }
    assert.equal(
      h.events.toolCalls.filter((call) => call.name === 'capture').length,
      1,
      `${label}: capture and prior work not replayed`,
    );
  }

  // 6. A reproducer report keeps its pre-existing P10 deferral when the breaker
  //    is open (first SSE failure trips it): deferred, no sleep, no 2nd call.
  {
    const startedAt = Date.now();
    const h = createTaskHarness(t, {
      role: 'reproducer',
      delaysMs: [5_000, 15_000],
      deferModelOutage: () => true,
      onModel({ isReport }) {
        return isReport
          ? sse200UnavailableRecord()
          : okDecisionRecord(true, []);
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.ok(Date.now() - startedAt < 1000, 'reproducer: no sleep');
    assert.equal(h.events.reportCalls, 1);
    assert.equal(h.events.deferOutageCalls.length, 1);
    assert.equal(h.events.finishes.length, 0);
    assert.equal(h.events.stops.length, 0);
  }

  // 7. Once any browser action is dispatched, the same task cannot be
  //    requeued from the beginning; model retries continue from the call.
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      delaysMs: [0, 0],
      deferModelOutage: () => false,
      onModel({ isReport, decideCall, reportCall, currentSnapshot }) {
        if (!isReport) {
          if (decideCall === 1) {
            const snap = currentSnapshot();
            return okDecisionRecord(false, [
              {
                name: 'click',
                args: {
                  target: {
                    nodeId: 'main_btn_1',
                    frameId: 'main',
                    pageId: snap.pageId,
                    snapshotId: snap.snapshotId,
                  },
                },
              },
            ]);
          }
          if (decideCall === 2) return sse200UnavailableRecord();
          return okDecisionRecord(true, []);
        }
        if (reportCall === 1) return sse200UnavailableRecord();
        return okReportRecord('passed');
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(
      h.events.deferOutageCalls.length,
      0,
      'do not requeue after browser work',
    );
    assert.equal(h.events.decideCalls, 3);
    assert.equal(h.events.reportCalls, 2);
    assert.equal(
      h.events.toolCalls.filter((call) => call.name === 'click').length,
      1,
    );
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.finishes[0].result.agentReport.status, 'passed');
  }
});

test('cancellation aborts immediately before or during backoff (external AbortSignal and heartbeat cancelRequested)', async (t) => {
  // 1. Pre-aborted signal -> 0 model calls
  {
    const controller = new AbortController();
    controller.abort();
    let invoked = 0;
    await assert.rejects(
      () =>
        runWithTransientModelRetry({
          invoke: async () => {
            invoked += 1;
            return timeoutRecord();
          },
          signal: controller.signal,
          delaysMs: [5_000, 15_000],
        }),
      (error) => error instanceof DomainError && error.code === 'CANCELLED',
    );
    assert.equal(invoked, 0);
  }

  // 2. External AbortController aborts 30ms into 5s backoff during decide & report
  for (const stage of ['decide', 'report']) {
    const controller = new AbortController();
    const h = createTaskHarness(t, {
      role: 'executor',
      delaysMs: [5_000, 15_000],
      onModel({ isReport }) {
        if (
          (stage === 'decide' && !isReport) ||
          (stage === 'report' && isReport)
        ) {
          setTimeout(() => controller.abort(), 30);
          return timeoutRecord();
        }
        return okDecisionRecord(true, []);
      },
    });
    const startedAt = Date.now();
    assert.equal(await h.worker.once(controller.signal), true, stage);
    const elapsedMs = Date.now() - startedAt;
    assert.ok(
      elapsedMs < 500,
      `${stage}: abort must wake immediately (elapsed ${elapsedMs}ms)`,
    );
    assert.equal(
      stage === 'decide' ? h.events.decideCalls : h.events.reportCalls,
      1,
      `${stage}: must not retry after abort`,
    );
    assert.equal(h.events.finishes.length, 0, stage);
    assert.equal(h.events.stops.length, 1, stage);
    assert.equal(h.events.stops[0].failure.code, 'CANCELLED', stage);
  }

  // 3. Heartbeat returns cancelRequested: true during long backoff
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      heartbeatMs: 25,
      delaysMs: [5_000, 15_000],
      onHeartbeat(count, proof) {
        return {
          contextVersion: proof.contextVersion,
          cancelRequested: count >= 1,
        };
      },
      onModel() {
        return timeoutRecord();
      },
    });
    const startedAt = Date.now();
    assert.equal(await h.worker.once(), true);
    const elapsedMs = Date.now() - startedAt;
    assert.ok(
      elapsedMs < 500,
      `heartbeat cancelRequested must wake backoff immediately (elapsed ${elapsedMs}ms)`,
    );
    assert.equal(h.events.decideCalls, 1);
    assert.equal(h.events.finishes.length, 0);
    assert.equal(h.events.stops.length, 1);
    assert.equal(h.events.stops[0].failure.code, 'CANCELLED');
  }
});

test('after executing browser actions, subsequent decide and report retries only re-run read-only model calls and never replay browser actions', async (t) => {
  // 1. executor: round 0 click -> round 1 decide fails with MODEL_TIMEOUT then succeeds -> capture + final observe -> report fails with a gateway-exhausted SSE 200 SERVICE_UNAVAILABLE then succeeds
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      onModel({ isReport, decideCall, reportCall, currentSnapshot }) {
        if (!isReport) {
          if (decideCall === 1) {
            const snap = currentSnapshot();
            return okDecisionRecord(false, [
              {
                name: 'click',
                args: {
                  target: {
                    nodeId: 'main_btn_1',
                    frameId: 'main',
                    pageId: snap.pageId,
                    snapshotId: snap.snapshotId,
                  },
                },
              },
            ]);
          }
          if (decideCall === 2) return timeoutRecord();
          return okDecisionRecord(true, []);
        }
        if (reportCall === 1) return sse200UnavailableRecord(undefined, 3);
        return okReportRecord('passed');
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 3);
    assert.equal(h.events.reportCalls, 2);
    assert.equal(
      h.events.toolCalls.filter((call) => call.name === 'click').length,
      1,
      'browser click must execute strictly once',
    );
    assert.equal(
      h.events.toolCalls.filter((call) => call.name === 'capture').length,
      1,
      'capture must execute strictly once',
    );
    assert.equal(
      h.events.toolCalls.filter((call) => call.name === 'observe').length,
      1,
      'final observe must execute strictly once before report',
    );
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.finishes[0].result.agentReport.status, 'passed');
  }

  // 2. explorer: round 0 click -> round 1 decide fails with SSE 200 SERVICE_UNAVAILABLE then succeeds -> click strictly once
  {
    const h = createTaskHarness(t, {
      role: 'explorer',
      stage: 'explore',
      onModel({ decideCall, currentSnapshot }) {
        if (decideCall === 1) {
          const snap = currentSnapshot();
          return okDecisionRecord(false, [
            {
              name: 'click',
              args: {
                target: {
                  nodeId: 'main_btn_1',
                  frameId: 'main',
                  pageId: snap.pageId,
                  snapshotId: snap.snapshotId,
                },
              },
            },
          ]);
        }
        if (decideCall === 2) return sse200UnavailableRecord();
        return okDecisionRecord(true, []);
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 3);
    assert.equal(
      h.events.toolCalls.filter((call) => call.name === 'click').length,
      1,
      'explorer click must execute strictly once',
    );
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.finishes[0].result.stage, 'explore');
  }
});

test('independent budget reservation/settlement per retry, immediate stop on BUDGET_EXCEEDED, lease heartbeat renewal during backoff, and silent-lease retry cutoff', async (t) => {
  // 1. Each retry reserves & settles independently
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      onModel({ isReport, decideCall }) {
        if (!isReport && decideCall === 1) return timeoutRecord();
        if (!isReport && decideCall === 2) return sse200UnavailableRecord();
        return isReport ? okReportRecord('passed') : okDecisionRecord(true, []);
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 3);
    assert.equal(h.events.reportCalls, 1);
    assert.equal(h.events.reservations.length, 4);
    assert.equal(h.events.settlements.length, 4);
    assert.equal(
      new Set(h.events.reservations.map((r) => r.reservationId)).size,
      4,
      'every retry attempt must have its own reservation id',
    );
  }

  // 2. BUDGET_EXCEEDED on retry attempt stops immediately with budget_limit
  for (const stage of ['decide', 'report']) {
    const h = createTaskHarness(t, {
      role: 'executor',
      onModel({ isReport, decideCall, reportCall }) {
        if (stage === 'decide' && !isReport) {
          if (decideCall === 1) return timeoutRecord();
          throw new StorageError('BUDGET_EXCEEDED');
        }
        if (stage === 'report' && isReport) {
          if (reportCall === 1) return timeoutRecord();
          throw new StorageError('BUDGET_EXCEEDED');
        }
        return okDecisionRecord(true, []);
      },
    });
    assert.equal(await h.worker.once(), true, stage);
    assert.equal(
      stage === 'decide' ? h.events.decideCalls : h.events.reportCalls,
      2,
      `${stage}: must stop immediately after BUDGET_EXCEEDED without 3rd call`,
    );
    assert.equal(h.events.finishes.length, 0, stage);
    assert.equal(h.events.stops.length, 1, stage);
    assert.equal(h.events.stops[0].reason, 'budget_limit', stage);
    assert.equal(h.events.stops[0].failure.code, 'BUDGET_EXCEEDED', stage);
  }

  // 3. Heartbeat continues renewing lease during backoff sleep
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      heartbeatMs: 20,
      delaysMs: [90, 90],
      onModel({ isReport, decideCall }) {
        if (!isReport && decideCall === 1) return timeoutRecord();
        return isReport ? okReportRecord('passed') : okDecisionRecord(true, []);
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 2);
    assert.ok(
      h.events.heartbeats >= 3,
      `expected heartbeats during backoff, got ${h.events.heartbeats}`,
    );
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.finishes[0].result.agentReport.status, 'passed');
  }

  // 4. Silent heartbeat exceeding half lease stops retrying and keeps original error code
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      heartbeatMs: 5000,
      leaseSeconds: 0.1,
      delaysMs: [10, 10],
      async onModel() {
        await new Promise((resolve) => setTimeout(resolve, 65));
        return timeoutRecord();
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(
      h.events.decideCalls,
      1,
      'must not retry once silentMs >= leaseMs / 2',
    );
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.finishes[0].reasonCode, 'MODEL_TIMEOUT');
    assert.equal(
      h.events.finishes[0].result.agentReport.status,
      'inconclusive',
    );
    assert.equal(h.events.stops.length, 0);
  }
});

test('isolation boundaries: work.signIn, planner, finalizer, regression assertion, and direct worker.decide are untouched', async (t) => {
  // 1. planner (stage: 'plan') -> no transient retry (single model call)
  {
    const scratch = mkdtempSync(join(tmpdir(), 'localqa-p24-plan-'));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const projectId = randomUUID();
    const run = makeRun(projectId, randomUUID(), { phase: 'plan' });
    const taskId = randomUUID();
    let modelCalls = 0;
    const stops = [];
    const worker = new Worker({
      runtime: {
        async claim() {
          return {
            task: { id: taskId, runId: run.id, role: 'coordinator' },
            fencingToken: 1,
            leaseToken: 'tok',
            contextVersion: 1,
          };
        },
        async heartbeat() {
          return { contextVersion: 1, cancelRequested: false };
        },
        async work() {
          return {
            stage: 'plan',
            task: { id: taskId, role: 'coordinator' },
            run,
            targetUrl: run.targetUrl,
            contextId: randomUUID(),
            tlsPolicy: 'strict',
            session: {
              session: parseContract('SessionReport', {
                objective: '验证订单页',
                round: 1,
                status: 'reviewing',
                plan: '',
                caseIds: [],
                exploredUrls: [run.targetUrl],
                coverageGaps: [],
                summary: '',
                history: [],
              }),
              targetUrl: run.targetUrl,
              sources: [],
              observations: [],
              cases: [],
              findings: [],
              activeTasks: [],
              pendingExploreTargets: [],
              concurrency: 2,
            },
          };
        },
        async model() {
          modelCalls += 1;
          return timeoutRecord();
        },
        async stop(_proof, reason, failure) {
          stops.push({ reason, failure });
        },
      },
      browser: { async close() {} },
      scratch,
      heartbeatMs: 5000,
      transientModelRetryDelaysMs: [0, 0],
    });
    assert.equal(await worker.once(), true);
    assert.equal(modelCalls, 1);
    assert.equal(stops.length, 1);
    assert.equal(stops[0].failure.code, 'MODEL_TIMEOUT');
  }

  // 2. finalizer (stage: 'finalize') -> no transient retry, deterministic timeout fallback
  {
    const scratch = mkdtempSync(join(tmpdir(), 'localqa-p24-finalize-'));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const projectId = randomUUID();
    const run = makeRun(projectId, randomUUID(), { phase: 'finalize' });
    const taskId = randomUUID();
    let modelCalls = 0;
    let finished;
    const stops = [];
    const worker = new Worker({
      runtime: {
        async claim() {
          return {
            task: { id: taskId, runId: run.id, role: 'finalizer' },
            fencingToken: 1,
            leaseToken: 'tok',
            contextVersion: 1,
          };
        },
        async heartbeat() {
          return { contextVersion: 1, cancelRequested: false };
        },
        async work() {
          return {
            stage: 'finalize',
            task: {
              id: taskId,
              role: 'finalizer',
              attempt: PLAN_ATTEMPT_LIMIT,
            },
            run,
            targetUrl: run.targetUrl,
            contextId: randomUUID(),
            tlsPolicy: 'strict',
            session: {
              session: parseContract('SessionReport', {
                objective: '验证订单页',
                round: 1,
                status: 'reviewing',
                plan: '',
                caseIds: [],
                exploredUrls: [run.targetUrl],
                coverageGaps: [],
                summary: '',
                history: [],
              }),
              targetUrl: run.targetUrl,
              sources: [],
              observations: [],
              cases: [],
              findings: [],
              activeTasks: [],
              pendingExploreTargets: [],
              concurrency: 2,
            },
          };
        },
        async model() {
          modelCalls += 1;
          return timeoutRecord();
        },
        async finish(_proof, result) {
          finished = result;
        },
        async stop(_proof, reason, failure) {
          stops.push({ reason, failure });
        },
      },
      browser: { async close() {} },
      scratch,
      heartbeatMs: 5000,
      transientModelRetryDelaysMs: [0, 0],
    });
    assert.equal(await worker.once(), true);
    assert.equal(modelCalls, 1);
    assert.deepEqual(stops, []);
    assert.ok(finished.conclusion);
    assert.match(
      finished.conclusion.overview,
      /模型服务异常（MODEL_TIMEOUT）/u,
    );
  }

  // 3. work.signIn (P21 #5) -> untouched, defers via sign-in path only once
  {
    const scratch = mkdtempSync(join(tmpdir(), 'localqa-p24-signin-'));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const projectId = randomUUID();
    const run = makeRun(projectId, randomUUID());
    const taskId = randomUUID();
    let authProfileCalls = 0;
    const signInDefers = [];
    const worker = new Worker({
      runtime: {
        async claim() {
          return {
            task: { id: taskId, runId: run.id, role: 'executor' },
            fencingToken: 1,
            leaseToken: 'tok',
            contextVersion: 1,
          };
        },
        async heartbeat() {
          return { contextVersion: 1, cancelRequested: false };
        },
        async work() {
          return {
            stage: 'execute',
            task: { id: taskId, role: 'executor' },
            run,
            targetUrl: run.targetUrl,
            contextId: randomUUID(),
            tlsPolicy: 'strict',
            signIn: true,
            definition: makeCaseDefinition(projectId, run.id, randomUUID()),
          };
        },
        async authProfile() {
          authProfileCalls += 1;
          throw new StorageError('MODEL_TIMEOUT');
        },
        async deferSignInRetry(_proof, failure) {
          signInDefers.push(failure.code);
          return true;
        },
      },
      browser: { async close() {} },
      scratch,
      heartbeatMs: 5000,
      transientModelRetryDelaysMs: [0, 0],
    });
    assert.equal(await worker.once(), true);
    assert.equal(authProfileCalls, 1);
    assert.deepEqual(signInDefers, ['MODEL_TIMEOUT']);
  }

  // 4. Direct worker.decide() without transientRetry (used by regression ai_action and direct callers) -> strictly 1 call
  {
    const scratch = mkdtempSync(join(tmpdir(), 'localqa-p24-direct-'));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    let modelCalls = 0;
    const worker = new Worker({
      runtime: {
        async model() {
          modelCalls += 1;
          return timeoutRecord();
        },
      },
      browser: { async close() {} },
      scratch,
      transientModelRetryDelaysMs: [0, 0],
    });
    const proof = {
      taskId: randomUUID(),
      fencingToken: 1,
      leaseToken: 'tok',
      contextVersion: 1,
    };
    const record = await worker.decide(
      proof,
      'executor',
      [{ role: 'user', content: [{ type: 'text', text: 'step' }] }],
      new AbortController().signal,
      true,
      'regression_ai_action',
    );
    assert.equal(modelCalls, 1);
    assert.equal(record.errorCode, 'MODEL_TIMEOUT');
  }

  // 5. Regression assertion (purpose: 'assert') -> post-action verdict, strictly 1 model call (zero retry)
  {
    const criterion = {
      id: 'c_1',
      kind: 'semantic',
      description: '页面显示查询结果',
      sourceKind: 'inferred',
      sourceRef: 'regression:1',
    };
    const steps = compileRegression(
      {
        schemaVersion: 1,
        kind: 'localqa/test',
        id: 'reg-assert',
        name: 'Regression Assert Isolation',
        criteria: [criterion],
        steps: [
          { kind: 'navigate', url: 'http://fixture.local/orders' },
          { kind: 'assert', criterionId: 'c_1' },
        ],
      },
      {
        projectId: 'p',
        env: {},
        allowedOrigins: ['http://fixture.local'],
        maxExpandedSteps: 10,
        resolveModule: () => undefined,
      },
    );
    const assertionCalls = [];
    const h = createTaskHarness(t, {
      role: 'executor',
      executionMode: 'regression',
      extraWork: {
        definition: {
          ...makeCaseDefinition(randomUUID(), randomUUID(), randomUUID()),
          criteria: [criterion],
          regression: {
            sourceVersionId: randomUUID(),
            sourceDocumentSha256: 'a'.repeat(64),
          },
        },
        regressionPlan: { steps },
      },
      onModel({ role, payload }) {
        assertionCalls.push({ role, purpose: payload.purpose });
        return timeoutRecord();
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.deepEqual(assertionCalls, [
      { role: 'assertion', purpose: 'assert' },
    ]);
    assert.equal(h.events.totalModelCalls, 1);
  }
});

test('regression ai_action malformed decisions retry before the action loop without replay', async (t) => {
  const criterion = {
    id: 'c_1',
    kind: 'semantic',
    description: '页面有可查询结果',
    sourceKind: 'inferred',
    sourceRef: 'regression:ai-action-retry',
  };
  const regressionPlan = compileRegression(
    {
      schemaVersion: 1,
      kind: 'localqa/test',
      id: 'reg-ai-retry',
      name: 'Malformed AI action retry',
      criteria: [criterion],
      steps: [
        {
          kind: 'ai_action',
          goal: '确认当前页面状态',
          criteriaIds: ['c_1'],
          maxToolCalls: 1,
        },
      ],
    },
    {
      projectId: 'p',
      env: {},
      allowedOrigins: ['http://fixture.local'],
      maxExpandedSteps: 10,
      resolveModule: () => undefined,
    },
  );
  let aiCalls = 0;
  const h = createTaskHarness(t, {
    role: 'executor',
    executionMode: 'regression',
    extraWork: {
      definition: {
        ...makeCaseDefinition(randomUUID(), randomUUID(), randomUUID()),
        criteria: [criterion],
        regression: {
          sourceVersionId: randomUUID(),
          sourceDocumentSha256: 'a'.repeat(64),
        },
      },
      regressionPlan: { steps: regressionPlan },
    },
    onModel({ role, payload }) {
      if (
        role === 'executor' &&
        payload.toolProfile === 'regression_ai_action'
      ) {
        aiCalls++;
        return aiCalls === 1 ? malformedRecord() : okDecisionRecord(true, []);
      }
      return timeoutRecord();
    },
  });
  assert.equal(await h.worker.once(), true);
  assert.equal(aiCalls, 2);
  assert.equal(
    h.events.toolCalls.filter((call) => call.name === 'click').length,
    0,
  );
});

test('regression ai_action exhaustion normalizes malformed output to MODEL_FAILURE', async (t) => {
  const criterion = {
    id: 'c_1',
    kind: 'semantic',
    description: '页面有可查询结果',
    sourceKind: 'inferred',
    sourceRef: 'regression:ai-action-exhaustion',
  };
  const regressionPlan = compileRegression(
    {
      schemaVersion: 1,
      kind: 'localqa/test',
      id: 'reg-ai-exhaustion',
      name: 'Malformed AI action exhaustion',
      criteria: [criterion],
      steps: [
        {
          kind: 'ai_action',
          goal: '确认当前页面状态',
          criteriaIds: ['c_1'],
          maxToolCalls: 1,
        },
      ],
    },
    {
      projectId: 'p',
      env: {},
      allowedOrigins: ['http://fixture.local'],
      maxExpandedSteps: 10,
      resolveModule: () => undefined,
    },
  );
  let aiCalls = 0;
  const h = createTaskHarness(t, {
    role: 'executor',
    executionMode: 'regression',
    extraWork: {
      definition: {
        ...makeCaseDefinition(randomUUID(), randomUUID(), randomUUID()),
        criteria: [criterion],
        regression: {
          sourceVersionId: randomUUID(),
          sourceDocumentSha256: 'a'.repeat(64),
        },
      },
      regressionPlan: { steps: regressionPlan },
    },
    onModel({ role, payload }) {
      if (
        role === 'executor' &&
        payload.toolProfile === 'regression_ai_action'
      ) {
        aiCalls++;
        return malformedRecord();
      }
      return timeoutRecord();
    },
  });
  assert.equal(await h.worker.once(), true);
  assert.equal(aiCalls, 3);
  assert.equal(h.events.finishes[0]?.reasonCode, 'MODEL_FAILURE');
});

test('D2: MODEL_TIMEOUT is retried at most once while SERVICE_UNAVAILABLE and RATE_LIMITED are retried up to twice', async () => {
  assert.equal(MAX_MODEL_TIMEOUT_RETRIES, 1);
  const run = async (sequence) => {
    let invoked = 0;
    const outcome = await runWithTransientModelRetry({
      invoke: async () => sequence[Math.min(invoked++, sequence.length - 1)](),
      signal: new AbortController().signal,
      delaysMs: [0, 0],
    });
    return { invoked, outcome };
  };
  const always = (make) => [make];
  assert.equal((await run(always(timeoutRecord))).invoked, 2);
  assert.equal(
    (await run(always(timeoutRecord))).outcome.record.errorCode,
    'MODEL_TIMEOUT',
  );
  assert.equal((await run(always(sse200UnavailableRecord))).invoked, 3);
  assert.equal((await run(always(sse200RateLimitedRecord))).invoked, 3);
  // A timeout after an SSE retry may still use the second retry once.
  assert.equal(
    (await run([sse200UnavailableRecord, timeoutRecord, timeoutRecord]))
      .invoked,
    3,
  );
  // An SSE failure after the one timeout retry may use the second retry.
  assert.equal(
    (await run([timeoutRecord, sse200UnavailableRecord, timeoutRecord]))
      .invoked,
    3,
  );
  // Two timeouts: the second is final.
  assert.equal(
    (await run([timeoutRecord, timeoutRecord, okDecisionRecord])).invoked,
    2,
  );
});

test('D2: back-off plus retried attempts stay within the 180 s window per call', async () => {
  assert.equal(TRANSIENT_MODEL_RETRY_WINDOW_MS, 180_000);
  const fakeClock = () => {
    let clock = 0;
    return {
      now: () => clock,
      advance: (ms) => {
        clock += ms;
      },
      sleep: async (ms) => {
        clock += ms;
      },
    };
  };
  const timeoutAfter = (latencyMs) => ({ ...timeoutRecord(), latencyMs });

  // A timed-out call ran to its deadline: 5 s back-off + another attempt of
  // the same length must fit in 180 s (175 s does, exactly).
  for (const [latencyMs, expectedCalls] of [
    [60_000, 2],
    [120_000, 2],
    [175_000, 2],
    [175_001, 1],
    [180_000, 1],
    [300_000, 1],
  ]) {
    const clock = fakeClock();
    let invoked = 0;
    await runWithTransientModelRetry({
      invoke: async () => {
        invoked += 1;
        clock.advance(latencyMs);
        return timeoutAfter(latencyMs);
      },
      signal: new AbortController().signal,
      delaysMs: [5_000, 15_000],
      now: clock.now,
      sleep: clock.sleep,
    });
    assert.equal(invoked, expectedCalls, `timeout after ${latencyMs} ms`);
  }

  // SSE failures: the second retry needs elapsed + 15 s + a 60 s attempt.
  for (const [secondLatencyMs, expectedCalls] of [
    [90_000, 3],
    [110_000, 2],
  ]) {
    const clock = fakeClock();
    let invoked = 0;
    await runWithTransientModelRetry({
      invoke: async () => {
        invoked += 1;
        clock.advance(invoked === 2 ? secondLatencyMs : 1_000);
        return sse200UnavailableRecord();
      },
      signal: new AbortController().signal,
      delaysMs: [5_000, 15_000],
      now: clock.now,
      sleep: clock.sleep,
    });
    assert.equal(
      invoked,
      expectedCalls,
      `second SSE attempt took ${secondLatencyMs} ms`,
    );
  }

  // A retried attempt that runs past the window is cut there and the
  // original failure stands (the worker cannot see a profile's deadline).
  {
    const first = sse200UnavailableRecord();
    let invoked = 0;
    const startedAt = Date.now();
    const outcome = await runWithTransientModelRetry({
      invoke: (_attempt, attemptSignal) => {
        invoked += 1;
        if (invoked === 1) return Promise.resolve(first);
        return new Promise((_resolve, reject) => {
          attemptSignal.addEventListener(
            'abort',
            () => reject(new DomainError('CANCELLED')),
            { once: true },
          );
        });
      },
      signal: new AbortController().signal,
      delaysMs: [0, 0],
      windowMs: 80,
      callTimeoutMs: 1,
    });
    assert.equal(invoked, 2);
    assert.equal(outcome.status, 'record');
    assert.equal(outcome.record, first);
    assert.ok(Date.now() - startedAt < 1000);
  }

  // The task's own cancellation during a retried attempt is still CANCELLED.
  {
    const controller = new AbortController();
    let invoked = 0;
    await assert.rejects(
      () =>
        runWithTransientModelRetry({
          invoke: (_attempt, attemptSignal) => {
            invoked += 1;
            if (invoked === 1) {
              setTimeout(() => controller.abort(), 20);
              return Promise.resolve(sse200UnavailableRecord());
            }
            return new Promise((_resolve, reject) => {
              attemptSignal.addEventListener(
                'abort',
                () => reject(new DomainError('CANCELLED')),
                { once: true },
              );
            });
          },
          signal: controller.signal,
          delaysMs: [0, 0],
        }),
      (error) => error instanceof DomainError && error.code === 'CANCELLED',
    );
    assert.equal(invoked, 2);
  }
});

test('D2: exhausted retry active-time windows record the failure without over-waiting', async (t) => {
  // Remaining run time gates the backoff for any transient error; timed-out
  // calls additionally reserve a full retry attempt.
  for (const [remainingMs, expectedCalls] of [
    [null, 2],
    [65_000, 2],
    [64_999, 1],
    [0, 1],
  ]) {
    let invoked = 0;
    await runWithTransientModelRetry({
      invoke: async () => {
        invoked += 1;
        return timeoutRecord();
      },
      signal: new AbortController().signal,
      delaysMs: [5_000, 15_000],
      sleep: async () => {},
      runDeadlineRemainingMs: () => remainingMs,
    });
    assert.equal(invoked, expectedCalls, `remaining ${remainingMs}`);
  }
  // SSE failures now respect the run budget for the wait itself.
  {
    let invoked = 0;
    await runWithTransientModelRetry({
      invoke: async () => {
        invoked += 1;
        return sse200UnavailableRecord();
      },
      signal: new AbortController().signal,
      delaysMs: [5_000, 15_000],
      sleep: async () => {},
      runDeadlineRemainingMs: () => 4_999,
    });
    assert.equal(invoked, 1, 'do not sleep past the run active-time limit');
  }

  // Estimate from the work snapshot minus the time since the lease claim.
  assert.equal(runActiveTimeRemainingMs({}, 0, 0), null);
  assert.equal(
    runActiveTimeRemainingMs(
      {
        budgetUsed: { activeSeconds: 1700 },
        effectiveConfig: { budget: { maxActiveSeconds: 1800 } },
      },
      1_000,
      31_000,
    ),
    70_000,
  );

  // The wait itself consumes run budget; after the first backoff there is no
  // budget for another retry.
  {
    let invoked = 0;
    let remainingMs = 5_000;
    await runWithTransientModelRetry({
      invoke: async () => {
        invoked += 1;
        return sse200UnavailableRecord();
      },
      signal: new AbortController().signal,
      delaysMs: [5_000, 15_000],
      sleep: async (ms) => {
        remainingMs -= ms;
      },
      runDeadlineRemainingMs: () => remainingMs,
    });
    assert.equal(invoked, 2);
    assert.equal(remainingMs, 0);
  }

  {
    const h = createTaskHarness(t, {
      role: 'executor',
      activeSeconds: 1790,
      onModel({ isReport }) {
        return isReport ? okReportRecord('passed') : timeoutRecord();
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 1);
    assert.equal(h.events.finishes.length, 1);
    assert.equal(h.events.finishes[0].reasonCode, 'MODEL_TIMEOUT');
    assert.equal(
      h.events.finishes[0].result.agentReport.status,
      'inconclusive',
    );
    assert.equal(h.events.stops.length, 0);
  }
  // Worker: ample budget -> the same timeout is retried once and recovers.
  {
    const h = createTaskHarness(t, {
      role: 'executor',
      activeSeconds: 0,
      onModel({ isReport, decideCall }) {
        if (isReport) return okReportRecord('passed');
        return decideCall === 1 ? timeoutRecord() : okDecisionRecord(true, []);
      },
    });
    assert.equal(await h.worker.once(), true);
    assert.equal(h.events.decideCalls, 2);
    assert.equal(h.events.finishes[0].result.agentReport.status, 'passed');
  }
});

test('keepProviderFailure: a retry the breaker refused before sending keeps the original failure', async () => {
  for (const keep of [true, false]) {
    const first = sse200UnavailableRecord();
    let invoked = 0;
    const outcome = await runWithTransientModelRetry({
      invoke: async () =>
        ++invoked === 1 ? first : circuitBlockedMockRecord(),
      signal: new AbortController().signal,
      delaysMs: [0, 0],
      keepProviderFailure: keep,
    });
    assert.equal(invoked, 3);
    assert.equal(outcome.status, 'record');
    if (keep) assert.equal(outcome.record, first);
    else assert.equal(outcome.record.providerCalls, 0);
  }
});
