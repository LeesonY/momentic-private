import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseContract } from '@localqa/contracts';
import { StorageError } from '@localqa/storage';
import { Worker } from '../dist/index.js';
import {
  DomainError,
  taskFailure,
  TRANSIENT_REPRODUCTION_FAILURES,
} from '@localqa/domain';

for (const outcome of [
  'malformed',
  'refused',
  'timeout',
  'provider_error',
  'unavailable',
  'rate_limited',
]) {
  test(`reproducer decision preserves only the ${outcome} failure category`, async () => {
    const worker = new Worker({
      runtime: {
        model: async () => ({
          requestResult: outcome,
          errorCode: 'VALIDATION_ERROR',
          data: null,
          rawOutput: 'SECRET password page text prompt',
        }),
      },
      browser: { close: async () => {} },
      scratch: '.',
    });
    await assert.rejects(
      worker.decide({}, 'reproducer', [], new AbortController().signal),
      (error) => {
        assert.equal(error.code, 'MODEL_FAILURE');
        assert.equal(error.outcome, outcome);
        const failure = taskFailure(error.code, error.outcome);
        assert.match(failure.detail, new RegExp(`^${outcome}:`));
        assert.ok(failure.detail.length <= 300);
        assert.doesNotMatch(
          JSON.stringify(error),
          /SECRET|password|page text|prompt/,
        );
        assert.doesNotMatch(
          JSON.stringify(failure),
          /SECRET|password|page text|prompt/,
        );
        return true;
      },
    );
  });
}

test('failed final report is a transient reproduction failure rather than an unexplained inconclusive verdict', async () => {
  const worker = new Worker({
    runtime: {
      model: async () => ({
        requestResult: 'malformed',
        errorCode: 'VALIDATION_ERROR',
        data: null,
      }),
    },
    browser: { close: async () => {} },
    scratch: '.',
  });
  const work = {
    definition: {
      id: randomUUID(),
      title: 'Fixture',
      summary: '',
      preconditions: [],
      outline: [],
      criteria: [],
    },
  };
  await assert.rejects(
    worker.agentReport(
      {},
      'reproducer',
      work,
      { nodes: [], title: 'Fixture', consoleSummary: [] },
      [],
      new AbortController().signal,
    ),
    (error) => error.code === 'MODEL_FAILURE' && error.outcome === 'malformed',
  );
});

test('unknown diagnostic is discarded and deterministic failures stay off the retry allowlist', () => {
  const failure = taskFailure('untrusted password', 'SECRET page text');
  assert.deepEqual(failure, {
    code: 'WORKER_FAILURE',
    detail: '执行器偶发失败，任务未完成',
  });
  for (const code of [
    'AUTH_FAILED',
    'POLICY_DENIED',
    'MODEL_NOT_CONFIGURED',
    'MODEL_BILLING_REQUIRED',
    'MODEL_CAPABILITY_MISSING',
    'CANCELLED',
    'BUDGET_EXCEEDED',
  ]) {
    assert.equal(TRANSIENT_REPRODUCTION_FAILURES.has(code), false);
  }
});

test('executor agentReport names the real model infrastructure code; a timeout, outage or rate limit ends the case inconclusive', async () => {
  const transient = new Set([
    'MODEL_TIMEOUT',
    'SERVICE_UNAVAILABLE',
    'RATE_LIMITED',
  ]);
  const assertOutcome = (outcome, expectedCode) => {
    if (!transient.has(expectedCode)) {
      assert.deepEqual(outcome, { report: null, missingReason: expectedCode });
      return;
    }
    assert.equal(outcome.missingReason, expectedCode);
    assert.equal(outcome.platformFailureReasonCode, expectedCode);
    assert.equal(outcome.report.status, 'inconclusive');
    assert.match(outcome.report.gaps[0], new RegExp(expectedCode));
  };
  const work = {
    definition: {
      id: randomUUID(),
      title: 'Fixture',
      summary: '',
      preconditions: [],
      outline: [],
      criteria: [],
    },
  };
  const emptySnapshot = { nodes: [], title: 'Fixture', consoleSummary: [] };
  const outcomeOf = (worker) =>
    worker.agentReportOutcome(
      {},
      'executor',
      work,
      emptySnapshot,
      [],
      new AbortController().signal,
    );

  // 1. Structured failure records (timeout, unavailable, rate_limited, context_exceeded, provider_rejected)
  for (const [record, expectedCode] of [
    [
      { requestResult: 'timeout', errorCode: 'MODEL_TIMEOUT', data: null },
      'MODEL_TIMEOUT',
    ],
    [
      {
        requestResult: 'unavailable',
        errorCode: 'SERVICE_UNAVAILABLE',
        data: null,
      },
      'SERVICE_UNAVAILABLE',
    ],
    [
      {
        requestResult: 'rate_limited',
        errorCode: 'RATE_LIMITED',
        data: null,
      },
      'RATE_LIMITED',
    ],
    [
      {
        requestResult: 'budget_exceeded',
        errorCode: 'BUDGET_EXCEEDED',
        data: null,
      },
      'MODEL_CONTEXT_EXCEEDED',
    ],
    [
      {
        requestResult: 'malformed',
        providerStatus: 400,
        errorCode: 'VALIDATION_ERROR',
        data: null,
      },
      'MODEL_FAILURE',
    ],
  ]) {
    const worker = new Worker({
      runtime: { model: async () => record },
      browser: { close: async () => {} },
      scratch: '.',
    });
    assertOutcome(await outcomeOf(worker), expectedCode);
    const report = await worker.agentReport(
      {},
      'executor',
      work,
      emptySnapshot,
      [],
      new AbortController().signal,
    );
    if (transient.has(expectedCode))
      assert.equal(report.status, 'inconclusive');
    else assert.equal(report, null);
  }

  // 2. Thrown provider errors: domain codes as they are, plain codes only from
  // the model vocabulary.
  for (const [thrown, expectedCode] of [
    [new DomainError('MODEL_TIMEOUT'), 'MODEL_TIMEOUT'],
    [
      Object.assign(new Error('MODEL_TIMEOUT'), { code: 'MODEL_TIMEOUT' }),
      'MODEL_TIMEOUT',
    ],
    [Object.assign(new Error('timeout'), { code: 'TIMEOUT' }), 'MODEL_TIMEOUT'],
    [new StorageError('SERVICE_UNAVAILABLE'), 'SERVICE_UNAVAILABLE'],
    [
      Object.assign(new Error('RATE_LIMITED'), { code: 'RATE_LIMITED' }),
      'RATE_LIMITED',
    ],
    [
      Object.assign(new Error('context'), { code: 'BUDGET_EXCEEDED' }),
      'MODEL_CONTEXT_EXCEEDED',
    ],
    // A socket code is not a model failure: plain missing report.
    [Object.assign(new Error('reset'), { code: 'ECONNRESET' }), null],
    [new StorageError('VALIDATION_ERROR'), null],
  ]) {
    const worker = new Worker({
      runtime: {
        model: async () => {
          throw thrown;
        },
      },
      browser: { close: async () => {} },
      scratch: '.',
    });
    assertOutcome(await outcomeOf(worker), expectedCode);
  }

  // 3. The run budget still stops the task, not just the report.
  const budgetWorker = new Worker({
    runtime: {
      model: async () => {
        throw new StorageError('BUDGET_EXCEEDED');
      },
    },
    browser: { close: async () => {} },
    scratch: '.',
  });
  await assert.rejects(
    outcomeOf(budgetWorker),
    (error) => error.code === 'BUDGET_EXCEEDED',
  );

  // Empty/refused output has no report-specific code; a parser-invalid or malformed report is a model failure.
  for (const [record, missingReason] of [
    [{ requestResult: 'ok', data: {} }, 'MODEL_FAILURE'],
    [
      { requestResult: 'malformed', errorCode: 'VALIDATION_ERROR', data: null },
      'MODEL_FAILURE',
    ],
    [
      { requestResult: 'refused', errorCode: 'MODEL_FAILURE', data: null },
      null,
    ],
  ]) {
    const worker = new Worker({
      runtime: { model: async () => record },
      browser: { close: async () => {} },
      scratch: '.',
    });
    assert.deepEqual(await outcomeOf(worker), {
      report: null,
      missingReason,
    });
  }
});

test('reproducer report: an unknown thrown code stays the retryable WORKER_FAILURE', async () => {
  const work = {
    definition: {
      id: randomUUID(),
      title: 'Fixture',
      summary: '',
      preconditions: [],
      outline: [],
      criteria: [],
    },
  };
  for (const [thrown, expectedCode] of [
    [
      Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
      'WORKER_FAILURE',
    ],
    [
      Object.assign(new Error('x'), { code: 'ERR_SOCKET_CLOSED' }),
      'WORKER_FAILURE',
    ],
    [Object.assign(new Error('timeout'), { code: 'TIMEOUT' }), 'MODEL_TIMEOUT'],
    [new DomainError('SERVICE_UNAVAILABLE'), 'SERVICE_UNAVAILABLE'],
  ]) {
    const worker = new Worker({
      runtime: {
        model: async () => {
          throw thrown;
        },
      },
      browser: { close: async () => {} },
      scratch: '.',
    });
    await assert.rejects(
      worker.agentReport(
        {},
        'reproducer',
        work,
        { nodes: [], title: 'Fixture', consoleSummary: [] },
        [],
        new AbortController().signal,
      ),
      (error) => error instanceof DomainError && error.code === expectedCode,
    );
    // Every one of these is retried as a reproduction.
    assert.ok(TRANSIENT_REPRODUCTION_FAILURES.has(expectedCode));
  }
});

test('executor Worker.once() records a failure code when a report is missing', async () => {
  const runScenario = async (
    reportRecord,
    expectedFailureCode,
    expectedReasonCode,
  ) => {
    const scratch = mkdtempSync(join(tmpdir(), 'localqa-report-timeout-'));
    const pageId = randomUUID();
    const taskId = randomUUID();
    const runId = randomUUID();
    const projectId = randomUUID();
    const caseId = randomUUID();
    const definition = parseContract('CaseDefinition', {
      id: caseId,
      runId,
      projectId,
      title: '结案模型超时用例',
      summary: '结案调用 MODEL_TIMEOUT 时保留真实错误码',
      preconditions: [],
      outline: ['打开页面'],
      criteria: [
        {
          id: 'c_1',
          kind: 'semantic',
          description: '页面正常渲染',
          sourceRef: 'session:planner',
          sourceKind: 'inferred',
        },
      ],
      version: 1,
    });
    const snap = parseContract('BrowserSnapshot', {
      snapshotId: randomUUID(),
      pageId,
      frameIds: ['main'],
      displayUrl: 'http://fixture.local/list',
      title: '列表',
      responseStatus: 200,
      capturedAt: '2026-10-17T00:00:00.000Z',
      stateVersion: 1,
      viewport: { width: 1280, height: 720 },
      nodes: [
        {
          nodeId: 'main_1',
          frameId: 'main',
          role: 'button',
          name: '查询',
          text: '查询',
          visible: true,
          enabled: true,
          bounds: { left: 0, top: 0, width: 60, height: 32 },
        },
      ],
      screenshotRef: null,
      networkSummary: [],
      consoleSummary: [],
      truncated: false,
      redacted: true,
    });
    const finishes = [];
    try {
      const worker = new Worker({
        runtime: {
          async claim() {
            return {
              task: { id: taskId, role: 'executor' },
              fencingToken: 1,
              leaseToken: 't',
              contextVersion: 1,
            };
          },
          async work() {
            return {
              stage: 'execute',
              task: { id: taskId, role: 'executor' },
              definition,
              targetUrl: 'http://fixture.local/list',
              contextId: randomUUID(),
              run: {
                projectId,
                id: runId,
                executionMode: 'smoke',
                effectiveConfig: {
                  authProfileVersion: null,
                  actionPolicy: 'non_submitting',
                  allowedOrigins: ['http://fixture.local'],
                  budget: { maxActionsPerCase: 5, maxPages: 2, maxDepth: 1 },
                },
              },
            };
          },
          async requireAnonymousOrInput() {
            return true;
          },
          async grant() {
            return { step: { id: randomUUID(), seq: 1 } };
          },
          async record() {},
          async upload(_proof, artifact) {
            return { ...artifact, id: randomUUID() };
          },
          async model(_proof, _role, payload) {
            const schema = payload.outputSchema ?? {};
            if (
              Array.isArray(schema.required) &&
              schema.required.includes('bug')
            )
              return reportRecord;
            return { requestResult: 'ok', data: { done: true, toolCalls: [] } };
          },
          async finish(_proof, result, results, reasonCode) {
            finishes.push({ result, results, reasonCode });
          },
          async stop() {
            assert.fail(
              'smoke executor blocks its own case, not the whole run',
            );
          },
          async heartbeat() {
            return { contextVersion: 1, cancelRequested: false };
          },
        },
        browser: {
          async createSession() {
            return {
              id: randomUUID(),
              activePageId: pageId,
              getPageById() {
                return undefined;
              },
              async executeTool(call) {
                if (call.name === 'capture') {
                  const file = join(scratch, taskId, 'shot.png');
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
                      createdAt: new Date().toISOString(),
                      taskId,
                      stepId: null,
                      caseId,
                      snapshotId: null,
                    },
                  };
                }
                return { status: 'succeeded', reasonCode: null, data: snap };
              },
              async close() {},
            };
          },
          async close() {},
        },
        scratch,
        heartbeatMs: 10000,
        // Keep the transient-retry path (P24) but without real back-off sleeps.
        transientModelRetryDelaysMs: [0, 0],
      });
      assert.equal(await worker.once(), true);
      assert.equal(finishes.length, 1);
      // Not blocked: no report means inconclusive, with the real code as reason.
      assert.equal(finishes[0].reasonCode, expectedReasonCode);
      assert.equal(finishes[0].result.agentReport, null);
      assert.equal(finishes[0].result.failure.code, expectedFailureCode);
      assert.equal(finishes[0].results[0].result, 'unknown');
      assert.equal(
        finishes[0].results[0].reason,
        expectedReasonCode
          ? `执行代理没有提交报告（${expectedReasonCode}）`
          : '执行代理没有提交报告',
      );
      // The captured screenshot still backs the result.
      assert.equal(finishes[0].results[0].evidenceRefs.length, 1);
      return finishes[0];
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };
  await runScenario(
    { requestResult: 'malformed', errorCode: 'VALIDATION_ERROR', data: null },
    'MODEL_FAILURE',
    'MODEL_FAILURE',
  );
  await runScenario(
    { requestResult: 'refused', errorCode: 'MODEL_FAILURE', data: null },
    'AGENT_REPORT_MISSING',
    undefined,
  );
});
