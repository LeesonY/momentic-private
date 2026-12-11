import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { BrowserManager } from '@localqa/browser';
import { parseContract } from '@localqa/contracts';
import { DomainError, TRANSIENT_REPRODUCTION_FAILURES } from '@localqa/domain';
import { DatabaseUnavailableError } from '@localqa/storage';
import {
  ACTION_LEDGER_CHAR_LIMIT,
  Worker,
  actionLedger,
  taskStopReason,
} from '../dist/index.js';
import {
  checkPersistentBrowserHealth,
  probePersistentBrowserHealth,
} from '../../../deploy/images/worker-browser-health.mjs';
import { signInFixture } from './fixtures/task-sign-in.mjs';

const pageId = '22222222-2222-4222-8222-222222222222';

function makeSnapshot(stateVersion = 1) {
  return parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId,
    frameIds: ['main'],
    displayUrl: 'http://fixture.local/dashboard',
    title: 'Dashboard',
    responseStatus: 200,
    capturedAt: '2026-12-09T01:00:00.000Z',
    stateVersion,
    viewport: { width: 1280, height: 720 },
    nodes: [
      {
        nodeId: 'main_node_0',
        frameId: 'main',
        role: 'button',
        name: '查询',
        text: '查询',
        visible: true,
        enabled: true,
        bounds: { left: 0, top: 0, width: 120, height: 40 },
      },
    ],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  });
}

function makeCaseDefinition(ids) {
  return parseContract('CaseDefinition', {
    id: ids.case,
    runId: ids.run,
    projectId: ids.project,
    version: 1,
    title: '仪表盘查询检查',
    summary: '检查仪表盘页面交互与恢复',
    preconditions: [],
    outline: ['打开仪表盘并点击查询'],
    criteria: [
      {
        id: 'query_works',
        kind: 'semantic',
        description: '点击查询后页面响应正常',
        sourceKind: 'user_spec',
        sourceRef: 'brief:1',
      },
    ],
  });
}

async function runScriptedExecutor({
  decisions,
  executeTool,
  signal,
  maxActionsPerCase = 10,
  liveness,
}) {
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
    case: randomUUID(),
  };
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p22-worker-'));
  const entry = makeSnapshot(1);
  const toolCalls = [];
  const records = [];
  const finishes = [];
  const stops = [];
  const decisionPayloads = [];
  let modelCalls = 0;
  let seq = 0;

  const runtime = {
    async claim() {
      return {
        task: { id: ids.task, runId: ids.run, role: 'executor' },
        fencingToken: 1,
        leaseToken: 'fake',
        contextVersion: 1,
      };
    },
    async work() {
      return {
        stage: 'execute',
        task: { id: ids.task, role: 'executor' },
        targetUrl: entry.displayUrl,
        contextId: ids.context,
        definition: makeCaseDefinition(ids),
        run: {
          projectId: ids.project,
          id: ids.run,
          executionMode: 'smoke',
          effectiveConfig: {
            authProfileVersion: null,
            actionPolicy: 'non_submitting',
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
      modelCalls += 1;
      decisionPayloads.push(payload);
      const decision = decisions[modelCalls - 1] ?? {
        done: true,
        toolCalls: [],
      };
      return { requestResult: 'ok', data: decision };
    },
    async grant() {
      return { step: { id: randomUUID(), seq: ++seq } };
    },
    async record(_proof, _grant, status, recorded, _evidence, reasonCode) {
      records.push({
        status,
        reasonCode: reasonCode ?? null,
        snapshot: recorded ?? null,
      });
    },
    async upload(_proof, input) {
      return { ...input, id: randomUUID() };
    },
    async finish(_proof, result, criteria, code) {
      finishes.push({ result, criteria, code });
    },
    async stop(_proof, reason, failure) {
      stops.push({ reason, failure });
    },
    async heartbeat() {
      return { contextVersion: 1, cancelRequested: false };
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
        async executeTool(call, options) {
          toolCalls.push(call);
          if (call.name === 'navigate') {
            return { status: 'succeeded', reasonCode: null, data: entry };
          }
          return executeTool(call, { entry, options });
        },
        async cancel() {},
        async close() {},
        // A real BrowserSessionImpl exposes its Playwright context; the worker
        // reads browser liveness from it.
        ...(liveness
          ? {
              getContext: () => ({
                browser: () => ({ isConnected: () => liveness.connected }),
                pages: () => [{ isClosed: () => liveness.pagesClosed }],
              }),
            }
          : {}),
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
    assert.equal(await worker.once(signal), true);
    return {
      entry,
      toolCalls,
      records,
      finishes,
      stops,
      modelCalls,
      decisionPayloads,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test('taskStopReason maps BROWSER_UNAVAILABLE and WORKER_FAILURE to worker_failure (retryable, never setup_failure)', () => {
  for (const role of ['explorer', 'executor']) {
    assert.deepEqual(taskStopReason('BROWSER_UNAVAILABLE', role), {
      code: 'BROWSER_UNAVAILABLE',
      reason: 'worker_failure',
    });
    assert.deepEqual(taskStopReason('WORKER_FAILURE', role), {
      code: 'WORKER_FAILURE',
      reason: 'worker_failure',
    });
  }
  const repro = taskStopReason('BROWSER_UNAVAILABLE', 'reproducer');
  assert.deepEqual(repro, {
    code: 'BROWSER_UNAVAILABLE',
    reason: 'worker_failure',
  });
  assert.equal(
    TRANSIENT_REPRODUCTION_FAILURES.has(repro.code),
    true,
    'reproducer browser crash preserves its code and remains retryable',
  );
  assert.deepEqual(taskStopReason('POLICY_DENIED', 'executor'), {
    code: 'POLICY_DENIED',
    reason: 'setup_failure',
  });
  assert.deepEqual(taskStopReason('CAPTURE_FAILED', 'executor'), {
    code: 'CAPTURE_FAILED',
    reason: 'worker_failure',
  });
});

test('every decision lists all actions so far in its newest message only', async () => {
  const observe = (note) => ({
    done: false,
    note,
    toolCalls: [{ name: 'observe', args: {} }],
  });
  const { decisionPayloads } = await runScriptedExecutor({
    decisions: [observe('先看列表'), observe('已翻到第 2 页，回到第 1 页')],
    executeTool: (_call, { entry }) => ({
      status: 'succeeded',
      reasonCode: null,
      data: entry,
    }),
  });
  const ledgers = decisionPayloads.slice(0, 3).map(({ messages }) =>
    messages.map(
      ({ content }) =>
        content
          .map((part) => part.text)
          .filter((text) => text.startsWith('{"actionsSoFar"'))
          .map((text) => JSON.parse(text).actionsSoFar)[0] ?? null,
    ),
  );
  assert.ok(ledgers[0].every((ledger) => ledger === null));
  assert.deepEqual(ledgers[1].filter(Boolean), [
    ['1. observe；已执行；说明：先看列表'],
  ]);
  assert.deepEqual(ledgers[2].filter(Boolean), [
    [
      '1. observe；已执行；说明：先看列表',
      '2. observe；已执行；说明：已翻到第 2 页，回到第 1 页',
    ],
  ]);
  // The gateway trims history but keeps the newest message.
  assert.ok(ledgers[2].at(-1));
});

test('the action list keeps every step readable within its limit', () => {
  const trail = Array.from({ length: 60 }, (_, index) => ({
    seq: index,
    action: index === 59 ? 'type_text' : 'click',
    target: `button 第 ${index} 个按钮`,
    ...(index === 59 ? { value: 'LQA-TEST-1' } : {}),
    executed: index !== 58,
    ...(index === 58 ? { reasonCode: 'VERSION_CONFLICT' } : {}),
    textChanges: `点击后新出现：${'很长的变化'.repeat(60)}`,
  }));
  const lines = actionLedger(trail);
  assert.equal(lines.length, 60, 'no step is dropped');
  assert.ok(lines.join('').length <= ACTION_LEDGER_CHAR_LIMIT);
  assert.equal(lines[0], '1. click button 第 0 个按钮；已执行');
  assert.match(lines[58], /^59\. click .*；未执行（VERSION_CONFLICT）；/);
  assert.match(
    lines[59],
    /^60\. type_text .*「LQA-TEST-1」；已执行；点击后新出现/,
  );

  const huge = actionLedger(
    Array.from({ length: 400 }, () => ({
      action: 'click',
      target: '按'.repeat(60),
      executed: true,
    })),
  );
  assert.match(huge[0], /^（更早的 \d+ 步已省略）$/);
  assert.match(huge.at(-1), /^400\. /);
  assert.ok(huge.join('').length <= ACTION_LEDGER_CHAR_LIMIT + 40);
});

test('a busy platform database never stops an agent task as a model failure', async () => {
  for (const [role, reason, code] of [
    ['executor', 'worker_failure', 'WORKER_FAILURE'],
    ['explorer', 'worker_failure', 'WORKER_FAILURE'],
    // Planning keeps the code its own bounded retry looks for.
    ['coordinator', 'model_failure', 'SERVICE_UNAVAILABLE'],
  ]) {
    const scratch = mkdtempSync(join(tmpdir(), 'localqa-db-busy-'));
    const stops = [];
    try {
      const worker = new Worker({
        runtime: {
          async claim() {
            return {
              task: { id: randomUUID(), runId: randomUUID(), role },
              fencingToken: 1,
              leaseToken: 'fake',
              contextVersion: 1,
            };
          },
          async work() {
            throw new DatabaseUnavailableError();
          },
          async stop(_proof, stopReason, failure) {
            stops.push([stopReason, failure.code]);
          },
          async heartbeat() {
            return { contextVersion: 1, cancelRequested: false };
          },
        },
        browser: {},
        scratch,
        heartbeatMs: 10000,
      });
      await worker.once();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    assert.deepEqual(stops, [[reason, code]], role);
  }
});

test('P22 #1: work.signIn createSession crash stops as worker_failure/BROWSER_UNAVAILABLE (never AUTH_FAILED) and next task recovers', async () => {
  for (const role of ['explorer', 'executor', 'reproducer']) {
    const fixture = signInFixture({ role });
    const stops = [];
    fixture.runtime.stop = async (_proof, reason, failure) => {
      fixture.history.push(`stop:${reason}`);
      stops.push({ reason, failure });
    };
    const originalCreateSession = fixture.browser.createSession.bind(
      fixture.browser,
    );
    let crashedOnce = false;
    fixture.browser.createSession = async (options) => {
      if (!crashedOnce) {
        crashedOnce = true;
        throw new Error(
          'browserContext.newPage: Target page, context or browser has been closed',
        );
      }
      return originalCreateSession(options);
    };

    try {
      const worker = new Worker({
        runtime: fixture.runtime,
        browser: fixture.browser,
        scratch: fixture.scratch,
        heartbeatMs: 10000,
      });
      worker.agentReport = async () => ({
        status: 'passed',
        summary: '自愈后正常登录并执行通过',
        verified: ['工作台可见'],
        gaps: [],
        criteria: [
          { criterionId: 'dashboard', result: 'passed', reason: '内容可见' },
        ],
        bug: null,
      });

      // Attempt 1: createSession crashes -> must route to worker_failure, never AUTH_FAILED.
      assert.equal(await worker.once(), true);
      assert.equal(
        fixture.finishes.length,
        0,
        `${role}: must not reportBlockedSettled with AUTH_FAILED`,
      );
      assert.equal(
        fixture.history.includes('allocate'),
        false,
        `${role}: crash happened before auth allocation`,
      );
      assert.equal(stops.length, 1);
      assert.equal(stops[0].reason, 'worker_failure');
      assert.equal(stops[0].failure.code, 'BROWSER_UNAVAILABLE');

      // Attempt 2: after browser self-heals, the next task signs in and succeeds cleanly.
      assert.equal(await worker.once(), true);
      assert.equal(stops.length, 1, `${role}: recovered task must not stop`);
      assert.equal(fixture.finishes.length, 1);
      assert.deepEqual(fixture.ends, ['signed_in']);
      assert.equal(fixture.finishes[0].code, undefined);
      if (role !== 'explorer') {
        assert.equal(fixture.finishes[0].result.agentReport.status, 'passed');
      }
      assert.equal(fixture.finishes[0].result.signInFailure, undefined);
    } finally {
      await fixture.cleanup();
    }
  }
});

test('P22 #1: work.signIn mid-login browser disconnect stops as worker_failure, while an unreachable login host stays a sign-in block', async () => {
  // Sub-case A: the sign-in outcome says BROWSER_UNAVAILABLE while the
  // task's browser is still alive. In a sign-in outcome that code is an
  // unreachable login host (AUTH_HOST_UNREACHABLE): it stays a reported
  // sign-in block with its own reason, never a worker stop.
  {
    const fixture = signInFixture({
      role: 'executor',
      modelError: new DomainError('BROWSER_UNAVAILABLE'),
    });
    const stops = [];
    fixture.runtime.stop = async (_proof, reason, failure) => {
      stops.push({ reason, failure });
    };
    try {
      const worker = new Worker({
        runtime: fixture.runtime,
        browser: fixture.browser,
        scratch: fixture.scratch,
        heartbeatMs: 10000,
      });
      assert.equal(await worker.once(), true);
      assert.deepEqual(stops, []);
      assert.equal(fixture.finishes.length, 1);
      assert.equal(
        fixture.finishes[0].result.signInFailure?.reasonCode,
        'BROWSER_UNAVAILABLE',
      );
    } finally {
      await fixture.cleanup();
    }
  }

  // Sub-case B: browser disconnects mid-login while auth-flow falls back to generic AUTH_FAILED.
  {
    let health = {
      status: 'connected',
      connected: true,
      hasBrowser: true,
      lastDisconnectedAt: null,
    };
    const fixture = signInFixture({
      role: 'executor',
      onAuthModel() {
        health = {
          status: 'idle',
          connected: false,
          hasBrowser: false,
          lastDisconnectedAt: '2026-12-09T01:05:00.000Z',
        };
      },
      modelError: new Error('Target page, context or browser has been closed'),
    });
    fixture.browser.getBrowserHealth = () => health;
    const stops = [];
    fixture.runtime.stop = async (_proof, reason, failure) => {
      stops.push({ reason, failure });
    };
    try {
      const worker = new Worker({
        runtime: fixture.runtime,
        browser: fixture.browser,
        scratch: fixture.scratch,
        heartbeatMs: 10000,
      });
      assert.equal(await worker.once(), true);
      assert.equal(
        fixture.finishes.length,
        0,
        'mid-login browser crash must not finish as AUTH_FAILED',
      );
      assert.deepEqual(stops, [
        {
          reason: 'worker_failure',
          failure: { code: 'BROWSER_UNAVAILABLE' },
        },
      ]);
    } finally {
      await fixture.cleanup();
    }
  }
});

test('P22 #3: action or observe returning BROWSER_UNAVAILABLE exits action loop immediately (1 call, 0 loop)', async () => {
  for (const call of [
    {
      name: 'click',
      args: {
        target: {
          snapshotId: randomUUID(),
          pageId,
          nodeId: 'main_node_0',
        },
      },
    },
    { name: 'observe', args: {} },
  ]) {
    const result = await runScriptedExecutor({
      decisions: Array.from({ length: 10 }, () => ({
        done: false,
        toolCalls: [call],
      })),
      executeTool() {
        return {
          status: 'failed',
          reasonCode: 'BROWSER_UNAVAILABLE',
          data: null,
        };
      },
    });
    assert.deepEqual(
      result.toolCalls.map((entry) => entry.name),
      ['navigate', call.name],
      `${call.name}: must abort loop without recovery_observation or capture`,
    );
    assert.equal(result.modelCalls, 1, `${call.name}: no second model turn`);
    assert.equal(
      result.finishes.length,
      0,
      `${call.name}: must not call reportBlockedSettled`,
    );
    assert.deepEqual(result.stops, [
      {
        reason: 'worker_failure',
        failure: { code: 'BROWSER_UNAVAILABLE' },
      },
    ]);
  }
});

test('P22 #3: failed observe (TARGET_NOT_FOUND) and failed recovery_observation abort immediately with 0 infinite loop', async () => {
  // (1) Original action is observe returning TARGET_NOT_FOUND -> exits immediately after 1 observe.
  const observeFailed = await runScriptedExecutor({
    decisions: Array.from({ length: 10 }, () => ({
      done: false,
      toolCalls: [{ name: 'observe', args: {} }],
    })),
    executeTool() {
      return { status: 'failed', reasonCode: 'TARGET_NOT_FOUND', data: null };
    },
  });
  assert.deepEqual(
    observeFailed.toolCalls.map((entry) => entry.name),
    ['navigate', 'observe'],
    'failed observe must never trigger recovery_observation or loop',
  );
  assert.equal(observeFailed.modelCalls, 1);
  assert.equal(observeFailed.finishes.length, 0);
  assert.deepEqual(observeFailed.stops, [
    {
      reason: 'worker_failure',
      failure: { code: 'BROWSER_UNAVAILABLE' },
    },
  ]);

  // (2) Click returns TARGET_NOT_FOUND, then recovery_observation fails (TARGET_NOT_FOUND / BROWSER_UNAVAILABLE / raw Error).
  for (const recoveryMode of [
    'TARGET_NOT_FOUND',
    'BROWSER_UNAVAILABLE',
    'RAW_THROW',
  ]) {
    const clickCall = {
      name: 'click',
      args: {
        target: {
          snapshotId: randomUUID(),
          pageId,
          nodeId: 'main_node_0',
        },
      },
    };
    const result = await runScriptedExecutor({
      decisions: Array.from({ length: 10 }, () => ({
        done: false,
        toolCalls: [clickCall],
      })),
      executeTool(call) {
        if (call.name === 'click') {
          return {
            status: 'failed',
            reasonCode: 'TARGET_NOT_FOUND',
            data: null,
          };
        }
        if (call.name === 'observe') {
          if (recoveryMode === 'RAW_THROW') {
            throw new Error(
              'page.evaluate: Target page, context or browser has been closed',
            );
          }
          return {
            status: 'failed',
            reasonCode: recoveryMode,
            data: null,
          };
        }
        return {
          status: 'failed',
          reasonCode: 'BROWSER_UNAVAILABLE',
          data: null,
        };
      },
    });
    assert.deepEqual(
      result.toolCalls.map((entry) => entry.name),
      ['navigate', 'click', 'observe'],
      `${recoveryMode}: recovery_observation runs at most once then aborts loop`,
    );
    assert.equal(result.modelCalls, 1, `${recoveryMode}: 0 extra model rounds`);
    assert.equal(
      result.finishes.length,
      0,
      `${recoveryMode}: no blocked finish`,
    );
    assert.deepEqual(result.stops, [
      {
        reason: 'worker_failure',
        failure: { code: 'BROWSER_UNAVAILABLE' },
      },
    ]);
  }
});

test('P22 #3: SIGTERM/AbortSignal during capture routes to interrupted (worker_failure/CANCELLED), never reportBlockedSettled', async () => {
  for (const captureBehavior of [
    'TARGET_NOT_FOUND',
    'BROWSER_UNAVAILABLE',
    'THROW',
  ]) {
    const controller = new AbortController();
    const result = await runScriptedExecutor({
      signal: controller.signal,
      decisions: [{ done: true, toolCalls: [] }],
      executeTool(call) {
        if (call.name === 'capture') {
          controller.abort('SIGTERM');
          if (captureBehavior === 'THROW') {
            throw new Error(
              'page.screenshot: Target page, context or browser has been closed',
            );
          }
          return {
            status: 'failed',
            reasonCode: captureBehavior,
            data: null,
          };
        }
        return { status: 'failed', reasonCode: 'TARGET_NOT_FOUND', data: null };
      },
    });
    assert.equal(
      result.finishes.length,
      0,
      `${captureBehavior}: aborted capture must never settle via reportBlockedSettled`,
    );
    assert.deepEqual(result.stops, [
      {
        reason: 'worker_failure',
        failure: { code: 'CANCELLED' },
      },
    ]);
    assert.equal(result.records.at(-1)?.status, 'cancelled');
  }

  // Also assert worker-entry.mjs wires shutdownController.signal into worker.once()
  // and aborts in-flight tasks before Promise.allSettled and browser.close().
  const entrySource = readFileSync(
    new URL('../../../deploy/images/worker-entry.mjs', import.meta.url),
    'utf8',
  );
  assert.match(entrySource, /shutdownController\.abort\(signal\)/);
  assert.match(entrySource, /worker\s*\.once\(shutdownController\.signal\)/);
  const abortIndex = entrySource.indexOf('shutdownController.abort(');
  const settledIndex = entrySource.indexOf('Promise.allSettled([...active])');
  const closeIndex = entrySource.indexOf('await browser.close()');
  assert.ok(
    abortIndex > 0 && settledIndex > abortIndex && closeIndex > settledIndex,
  );
});

test('P22 #1: capacityProbe persistent BrowserManager health detects disconnected browser, logs unhealthy, resets and fails probe', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p22-health-'));
  const readyFile = join(scratch, 'browser-ready');
  writeFileSync(readyFile, String(Date.now()));
  const warnings = [];
  let resetCalls = 0;
  let health = {
    status: 'disconnected',
    connected: false,
    hasBrowser: true,
    lastDisconnectedAt: '2026-12-09T01:10:00.000Z',
  };
  const fakeBrowser = {
    getBrowserHealth() {
      return health;
    },
    resetDisconnectedBrowser() {
      resetCalls += 1;
      health = {
        status: 'idle',
        connected: false,
        hasBrowser: false,
        lastDisconnectedAt: '2026-12-09T01:10:00.000Z',
      };
      return true;
    },
  };
  const state = { lastLoggedDisconnectedAt: null };

  try {
    // 1. Disconnected singleton -> rejects probe, removes browser-ready, resets dead handle, logs worker.browser.unhealthy.
    await assert.rejects(
      () =>
        probePersistentBrowserHealth(fakeBrowser, {
          scratch,
          state,
          warn: (line) => warnings.push(JSON.parse(line)),
        }),
      (error) => error?.code === 'BROWSER_UNAVAILABLE',
    );
    assert.equal(resetCalls, 1);
    assert.equal(existsSync(readyFile), false, 'browser-ready marker removed');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].event, 'worker.browser.unhealthy');
    assert.equal(warnings[0].status, 'disconnected');
    assert.equal(warnings[0].reset, true);

    // 2. After reset (status='idle' with lastDisconnectedAt), logs once and allows fresh Chromium launch probe to proceed.
    const idleResult1 = await probePersistentBrowserHealth(fakeBrowser, {
      scratch,
      state,
      warn: (line) => warnings.push(JSON.parse(line)),
    });
    assert.equal(idleResult1.healthy, true);
    assert.equal(warnings.length, 2);
    assert.equal(warnings[1].event, 'worker.browser.unhealthy');
    assert.equal(warnings[1].status, 'idle');

    // Repeated probe with same lastDisconnectedAt does not spam logs.
    const idleResult2 = checkPersistentBrowserHealth(fakeBrowser, state, {
      warn: (line) => warnings.push(JSON.parse(line)),
    });
    assert.equal(idleResult2.healthy, true);
    assert.equal(warnings.length, 2);

    // 3. Connected persistent browser is healthy with zero warnings.
    health = {
      status: 'connected',
      connected: true,
      hasBrowser: true,
      lastDisconnectedAt: null,
    };
    const connectedResult = await probePersistentBrowserHealth(fakeBrowser, {
      scratch,
      state,
      warn: (line) => warnings.push(JSON.parse(line)),
    });
    assert.equal(connectedResult.healthy, true);
    assert.equal(warnings.length, 2);
    assert.equal(state.lastLoggedDisconnectedAt, null);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('P22 #1: probePersistentBrowserHealth integrates with real BrowserManager when isConnected flips false', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p22-real-bm-'));
  const readyFile = join(scratch, 'browser-ready');
  writeFileSync(readyFile, String(Date.now()));
  let connected = true;
  let launches = 0;
  const makeFakeBrowser = () => {
    launches += 1;
    const emitter = new EventEmitter();
    return Object.assign(emitter, {
      isConnected: () => connected,
      async newContext() {
        const ctx = Object.assign(new EventEmitter(), {
          async newPage() {
            const page = Object.assign(new EventEmitter(), {
              isClosed: () => false,
              url: () => 'about:blank',
              viewportSize: () => ({ width: 1280, height: 720 }),
              frames: () => [],
              mainFrame() {
                return page;
              },
              setDefaultTimeout() {},
              setDefaultNavigationTimeout() {},
              async close() {},
            });
            return page;
          },
          pages: () => [],
          async close() {},
        });
        return ctx;
      },
      async close() {
        connected = false;
      },
    });
  };
  const manager = new BrowserManager({
    launchBrowser: async () => {
      connected = true;
      return makeFakeBrowser();
    },
  });
  const warnings = [];
  const state = { lastLoggedDisconnectedAt: null };
  try {
    const ids = {
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
    };
    const first = await manager.createSession(ids);
    assert.equal(launches, 1);
    assert.equal(manager.getBrowserHealth().status, 'connected');
    await first.close();

    // Simulate silent browser disconnect (isConnected flips false before disconnected event).
    connected = false;
    assert.equal(manager.getBrowserHealth().status, 'disconnected');

    await assert.rejects(
      () =>
        probePersistentBrowserHealth(manager, {
          scratch,
          state,
          warn: (line) => warnings.push(JSON.parse(line)),
        }),
      (error) => error?.code === 'BROWSER_UNAVAILABLE',
    );
    assert.equal(existsSync(readyFile), false);
    assert.equal(manager.getBrowserHealth().status, 'idle');
    assert.equal(warnings[0]?.event, 'worker.browser.unhealthy');
    assert.equal(warnings[0]?.reset, true);

    // Next session launches a fresh Chromium instance cleanly.
    const second = await manager.createSession({
      ...ids,
      taskId: randomUUID(),
    });
    assert.equal(launches, 2);
    assert.equal(manager.getBrowserHealth().status, 'connected');
    await second.close();
  } finally {
    await manager.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('P22 #1 race: concurrent recovery of shared BrowserManager still classifies Task A dead bound browser as BROWSER_UNAVAILABLE', async () => {
  // Task A is bound to browser b1; b1 crashes mid-login while Task B already
  // recovered shared BrowserManager to a healthy b2 (connected=true, lastDisconnectedAt=null).
  let b1Connected = true;
  const fixture = signInFixture({
    role: 'executor',
    onAuthModel() {
      b1Connected = false;
    },
    modelError: new Error('Target page, context or browser has been closed'),
  });
  fixture.context.browser = () => ({ isConnected: () => b1Connected });
  fixture.browser.getBrowserHealth = () => ({
    status: 'connected',
    connected: true,
    hasBrowser: true,
    lastDisconnectedAt: null,
  });
  const stops = [];
  fixture.runtime.stop = async (_proof, reason, failure) => {
    stops.push({ reason, failure });
  };
  try {
    const worker = new Worker({
      runtime: fixture.runtime,
      browser: fixture.browser,
      scratch: fixture.scratch,
      heartbeatMs: 10000,
    });
    assert.equal(await worker.once(), true);
    assert.equal(
      fixture.finishes.length,
      0,
      'Task A must not fall back to AUTH_FAILED when its own bound browser died',
    );
    assert.deepEqual(stops, [
      {
        reason: 'worker_failure',
        failure: { code: 'BROWSER_UNAVAILABLE' },
      },
    ]);
  } finally {
    await fixture.cleanup();
  }
});

test('P22 #3 P20 compat: observe on a closed secondary pageId recovers via active-tab observe when browser is alive, and stops if recovery fails', async () => {
  const closedSecondaryTabId = '33333333-3333-4333-8333-333333333333';
  const refreshed = makeSnapshot(2);
  const captureArtifactPath = join(
    tmpdir(),
    `localqa-p22-sec-tab-${randomUUID()}.png`,
  );

  // (1) Active tab is healthy: observe({ pageId: closedSecondaryTabId }) -> TARGET_NOT_FOUND
  //     triggers one recovery_observation (observe({})) that succeeds; task completes normally.
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
    case: randomUUID(),
  };
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p22-p20-tab-'));
  const entry = makeSnapshot(1);
  const toolCalls = [];
  const finishes = [];
  const stops = [];
  const modelPayloads = [];
  let modelCalls = 0;
  let observeCalls = 0;
  let seq = 0;
  const runtime = {
    async claim() {
      return {
        task: { id: ids.task, runId: ids.run, role: 'executor' },
        fencingToken: 1,
        leaseToken: 'fake',
        contextVersion: 1,
      };
    },
    async work() {
      return {
        stage: 'execute',
        task: { id: ids.task, role: 'executor' },
        targetUrl: entry.displayUrl,
        contextId: ids.context,
        definition: makeCaseDefinition(ids),
        run: {
          projectId: ids.project,
          id: ids.run,
          executionMode: 'smoke',
          effectiveConfig: {
            authProfileVersion: null,
            actionPolicy: 'non_submitting',
            allowedOrigins: ['http://fixture.local'],
            budget: { maxActionsPerCase: 6, maxPages: 4, maxDepth: 2 },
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
        return {
          requestResult: 'ok',
          data: {
            status: 'passed',
            summary: '主标签页存活，恢复观察后完成检查',
            verified: ['主标签页可见'],
            gaps: [],
            criteria: [
              {
                criterionId: 'query_works',
                result: 'passed',
                reason: '主标签页可正常观察',
              },
            ],
            bug: null,
          },
        };
      }
      modelCalls += 1;
      if (modelCalls === 1) {
        return {
          requestResult: 'ok',
          data: {
            done: false,
            toolCalls: [
              { name: 'observe', args: { pageId: closedSecondaryTabId } },
            ],
          },
        };
      }
      return { requestResult: 'ok', data: { done: true, toolCalls: [] } };
    },
    async grant() {
      return { step: { id: randomUUID(), seq: ++seq } };
    },
    async record() {},
    async upload(_proof, input) {
      return { ...input, id: randomUUID() };
    },
    async finish(_proof, result, criteria, code) {
      finishes.push({ result, criteria, code });
    },
    async stop(_proof, reason, failure) {
      stops.push({ reason, failure });
    },
    async heartbeat() {
      return { contextVersion: 1, cancelRequested: false };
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
        async executeTool(call) {
          toolCalls.push(call);
          if (call.name === 'navigate') {
            return { status: 'succeeded', reasonCode: null, data: entry };
          }
          if (call.name === 'observe') {
            observeCalls += 1;
            if (observeCalls === 1) {
              return {
                status: 'failed',
                reasonCode: 'TARGET_NOT_FOUND',
                data: null,
              };
            }
            return { status: 'succeeded', reasonCode: null, data: refreshed };
          }
          if (call.name === 'capture') {
            const shot = join(scratch, ids.task, 'shot.png');
            writeFileSync(shot, Buffer.from([137, 80, 78, 71]));
            return {
              status: 'succeeded',
              reasonCode: null,
              data: {
                id: randomUUID(),
                projectId: ids.project,
                runId: ids.run,
                taskId: ids.task,
                caseId: ids.case,
                stepId: null,
                snapshotId: null,
                kind: 'screenshot',
                status: 'available',
                bytes: 4,
                sha256: null,
                contentUrl: pathToFileURL(shot).href,
                redaction: 'not_needed',
                error: null,
                createdAt: '2026-12-09T01:00:00.000Z',
              },
            };
          }
          return {
            status: 'failed',
            reasonCode: 'TARGET_NOT_FOUND',
            data: null,
          };
        },
        async cancel() {},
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
    assert.equal(stops.length, 0, 'healthy multi-tab task must not be stopped');
    assert.equal(finishes.length, 1);
    assert.equal(finishes[0].result.agentReport.status, 'passed');
    assert.deepEqual(
      toolCalls.map((call) => call.name),
      ['navigate', 'observe', 'observe', 'capture', 'observe'],
    );
    assert.ok(
      JSON.stringify(modelPayloads[1]).includes(refreshed.snapshotId),
      'second model round receives recovery_observation snapshot',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(captureArtifactPath, { force: true });
  }

  // (2) If active tab is also dead when recovery_observation runs, loop still aborts immediately.
  const deadRecovery = await runScriptedExecutor({
    decisions: Array.from({ length: 10 }, () => ({
      done: false,
      toolCalls: [{ name: 'observe', args: { pageId: closedSecondaryTabId } }],
    })),
    executeTool() {
      return { status: 'failed', reasonCode: 'TARGET_NOT_FOUND', data: null };
    },
  });
  assert.deepEqual(
    deadRecovery.toolCalls.map((entry) => entry.name),
    ['navigate', 'observe', 'observe'],
  );
  assert.equal(deadRecovery.modelCalls, 1);
  assert.equal(deadRecovery.finishes.length, 0);
  assert.deepEqual(deadRecovery.stops, [
    {
      reason: 'worker_failure',
      failure: { code: 'BROWSER_UNAVAILABLE' },
    },
  ]);
});

test("review: BROWSER_UNAVAILABLE from an ordinary action on a live browser stays the agent's to handle; a gone browser stops the task", async () => {
  const click = {
    name: 'click',
    args: {
      target: { snapshotId: randomUUID(), pageId, nodeId: 'main_node_0' },
    },
  };
  // The executor's catch-all code for a refused navigation or a detached frame
  // is BROWSER_UNAVAILABLE. With the browser and a page alive the agent sees
  // the failure and decides the next step, as before P22.
  const alive = await runScriptedExecutor({
    decisions: [
      { done: false, toolCalls: [click] },
      { done: true, toolCalls: [] },
    ],
    liveness: { connected: true, pagesClosed: false },
    executeTool() {
      return {
        status: 'failed',
        reasonCode: 'BROWSER_UNAVAILABLE',
        data: null,
      };
    },
  });
  assert.deepEqual(alive.stops, []);
  assert.ok(alive.modelCalls >= 2, 'the agent gets another turn');
  assert.equal(alive.finishes.length, 1);

  for (const liveness of [
    { connected: false, pagesClosed: false },
    { connected: true, pagesClosed: true },
  ]) {
    const gone = await runScriptedExecutor({
      decisions: Array.from({ length: 10 }, () => ({
        done: false,
        toolCalls: [click],
      })),
      liveness,
      executeTool() {
        return {
          status: 'failed',
          reasonCode: 'BROWSER_UNAVAILABLE',
          data: null,
        };
      },
    });
    assert.equal(gone.modelCalls, 1, JSON.stringify(liveness));
    assert.equal(gone.finishes.length, 0);
    assert.deepEqual(gone.stops, [
      { reason: 'worker_failure', failure: { code: 'BROWSER_UNAVAILABLE' } },
    ]);
  }
});

test('review: observe of the last-observed tab that has closed itself recovers on the remaining tab while the browser is alive', async () => {
  let observes = 0;
  const result = await runScriptedExecutor({
    decisions: [
      { done: false, toolCalls: [{ name: 'observe', args: { pageId } }] },
      { done: true, toolCalls: [] },
    ],
    liveness: { connected: true, pagesClosed: false },
    executeTool(call, { entry }) {
      if (call.name !== 'observe')
        return { status: 'succeeded', reasonCode: null, data: entry };
      observes += 1;
      // The model's tab is gone; the platform's own recovery observation of
      // the active tab succeeds.
      return observes === 1
        ? { status: 'failed', reasonCode: 'TARGET_NOT_FOUND', data: null }
        : { status: 'succeeded', reasonCode: null, data: entry };
    },
  });
  assert.equal(observes, 2, 'one model observe plus one recovery observation');
  assert.deepEqual(result.stops, []);
  assert.equal(result.finishes.length, 1);
});

test('review: a shutdown abort during an imported-sign-in task stops as a worker stop, never a run-ending setup failure', async () => {
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
    case: randomUUID(),
  };
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p22-import-'));
  const shutdown = new AbortController();
  const stops = [];
  const finishes = [];
  let launches = 0;
  const runtime = {
    async claim() {
      return {
        task: { id: ids.task, runId: ids.run, role: 'executor' },
        fencingToken: 1,
        leaseToken: 'fake',
        contextVersion: 1,
      };
    },
    async work() {
      return {
        stage: 'execute',
        task: { id: ids.task, role: 'executor' },
        targetUrl: 'http://fixture.local/dashboard',
        contextId: ids.context,
        authStateId: randomUUID(),
        definition: makeCaseDefinition(ids),
        run: {
          projectId: ids.project,
          id: ids.run,
          executionMode: 'smoke',
          effectiveConfig: {
            authProfileVersion: 1,
            actionPolicy: 'non_submitting',
            allowedOrigins: ['http://fixture.local'],
            budget: { maxActionsPerCase: 10, maxPages: 4, maxDepth: 2 },
          },
        },
      };
    },
    async requireAnonymousOrInput() {
      return true;
    },
    async authProfile() {
      // SIGTERM arrives while the task is loading its sign-in state.
      shutdown.abort('SIGTERM');
      return {
        status: 'active',
        mode: 'form',
        allowedOrigins: ['http://fixture.local'],
        formConfig: {
          loginUrl: 'http://fixture.local/login',
          usernameTarget: { by: 'test_id', value: 'user' },
          passwordTarget: { by: 'test_id', value: 'pass' },
        },
      };
    },
    async finish(_proof, result, criteria, code) {
      finishes.push({ result, criteria, code });
    },
    async stop(_proof, reason, failure) {
      stops.push({ reason, failure });
    },
    async heartbeat() {
      return { contextVersion: 1, cancelRequested: false };
    },
  };
  const browser = new BrowserManager({
    launchBrowser: async () => {
      launches += 1;
      throw new Error('a cancelled task must not launch Chromium');
    },
  });
  try {
    const worker = new Worker({
      runtime,
      browser,
      scratch,
      heartbeatMs: 10000,
    });
    assert.equal(await worker.once(shutdown.signal), true);
    assert.equal(launches, 0);
    assert.equal(finishes.length, 0);
    assert.deepEqual(stops, [
      { reason: 'worker_failure', failure: { code: 'CANCELLED' } },
    ]);
  } finally {
    await browser.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('P25 #6: real captureSnapshot on dead browser during agent sign-in done-confirmation never writes signed_in or inaccessible-main and stops with BROWSER_UNAVAILABLE', async () => {
  let browserConnected = true;
  const fixture = signInFixture({ role: 'executor' });
  fixture.page.context = () => fixture.context;
  fixture.context.browser = () => ({ isConnected: () => browserConnected });
  const origEvaluate = fixture.page.evaluate.bind(fixture.page);
  const origEvaluateHandle = fixture.page.evaluateHandle.bind(fixture.page);
  let failOnFreshObserve = false;
  fixture.page.evaluate = async (...args) => {
    if (failOnFreshObserve) {
      browserConnected = false;
      throw new Error('Target page, context or browser has been closed');
    }
    return origEvaluate(...args);
  };
  fixture.page.evaluateHandle = async (...args) => {
    if (failOnFreshObserve) {
      browserConnected = false;
      throw new Error('Target page, context or browser has been closed');
    }
    return origEvaluateHandle(...args);
  };
  const origModel = fixture.runtime.model.bind(fixture.runtime);
  fixture.runtime.model = async (proof, role, request) => {
    const res = await origModel(proof, role, request);
    if (res?.data?.action === 'done') {
      // Simulate browser crash right as auth-flow invokes observeFresh() ->
      // real BrowserSessionImpl.getSnapshot({ forceFresh: true }) -> captureBrowserSnapshot().
      failOnFreshObserve = true;
    }
    return res;
  };
  const stops = [];
  fixture.runtime.stop = async (_proof, reason, failure) => {
    stops.push({ reason, failure });
  };
  try {
    const worker = new Worker({
      runtime: fixture.runtime,
      browser: fixture.browser,
      scratch: fixture.scratch,
      heartbeatMs: 10000,
    });
    assert.equal(await worker.once(), true);
    assert.ok(
      !fixture.ends.includes('signed_in'),
      'dead browser on final login observation must never mark auth session signed_in',
    );
    assert.deepEqual(fixture.ends, ['failed']);
    assert.ok(
      fixture.observations.every((snap) =>
        snap.nodes.every((node) => node.nodeId !== 'inaccessible-main'),
      ),
      'must never record an inaccessible-main fake snapshot',
    );
    assert.equal(fixture.finishes.length, 0);
    assert.deepEqual(stops, [
      { reason: 'worker_failure', failure: { code: 'BROWSER_UNAVAILABLE' } },
    ]);
  } finally {
    await fixture.cleanup();
  }
});

test('P25 #6: real captureSnapshot throwing during initial login observation spends zero auth model calls and aborts with BROWSER_UNAVAILABLE', async () => {
  let browserConnected = true;
  const fixture = signInFixture({ role: 'explorer' });
  fixture.work.stage = 'explore';
  fixture.work.definition = undefined;
  fixture.page.context = () => fixture.context;
  fixture.context.browser = () => ({ isConnected: () => browserConnected });
  const origEvaluate = fixture.page.evaluate.bind(fixture.page);
  const origEvaluateHandle = fixture.page.evaluateHandle.bind(fixture.page);
  // navigate_auth records observation #1; crash mid-capture on the subsequent
  // initial observeFresh() before any auth_agent LLM call runs.
  fixture.page.evaluate = async (...args) => {
    if (fixture.observations.length >= 1) {
      browserConnected = false;
      throw new Error('Target page, context or browser has been closed');
    }
    return origEvaluate(...args);
  };
  fixture.page.evaluateHandle = async (...args) => {
    if (fixture.observations.length >= 1) {
      browserConnected = false;
      throw new Error('Target page, context or browser has been closed');
    }
    return origEvaluateHandle(...args);
  };
  const stops = [];
  fixture.runtime.stop = async (_proof, reason, failure) => {
    stops.push({ reason, failure });
  };
  try {
    const worker = new Worker({
      runtime: fixture.runtime,
      browser: fixture.browser,
      scratch: fixture.scratch,
      heartbeatMs: 10000,
    });
    assert.equal(await worker.once(), true);
    assert.equal(
      fixture.models.length,
      0,
      'must abort before burning any auth_agent model calls on a fake snapshot',
    );
    assert.deepEqual(fixture.ends, ['failed']);
    assert.ok(
      fixture.observations.every((snap) =>
        snap.nodes.every((node) => node.nodeId !== 'inaccessible-main'),
      ),
    );
    assert.equal(fixture.finishes.length, 0);
    assert.deepEqual(stops, [
      { reason: 'worker_failure', failure: { code: 'BROWSER_UNAVAILABLE' } },
    ]);
  } finally {
    await fixture.cleanup();
  }
});
