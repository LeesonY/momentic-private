import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import { StorageError } from '@localqa/storage';
import {
  CIRCUIT_COOLDOWN_SECONDS,
  CIRCUIT_FAILURE_THRESHOLD,
  MAX_FINALIZER_OUTAGE_DEFERRALS,
  PLAN_ATTEMPT_LIMIT,
} from '@localqa/orchestrator';
import { Worker } from '../dist/index.js';

function makeSnapshot(stateVersion = 1) {
  return parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId: '22222222-2222-4222-8222-222222222222',
    frameIds: ['main'],
    displayUrl: 'https://fixture.test/orders',
    title: 'Orders',
    responseStatus: 200,
    capturedAt: '2026-12-06T18:00:00.000Z',
    stateVersion,
    viewport: { width: 1280, height: 720 },
    nodes: [
      {
        nodeId: 'main_node_0',
        frameId: 'main',
        role: 'heading',
        name: '订单明细',
        text: '订单明细',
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
}

function makeRun(projectId, runId, phase = 'plan') {
  const profileId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  return parseContract('Run', {
    id: runId,
    projectId,
    creatorId: randomUUID(),
    targetUrl: 'https://fixture.test/orders',
    executionMode: 'smoke',
    status: 'running',
    phase,
    completion: 'none',
    terminationReason: null,
    contextVersion: 1,
    version: 1,
    createdAt: '2026-12-06T18:00:00.000Z',
    updatedAt: '2026-12-06T18:00:00.000Z',
    effectiveConfig: {
      allowedOrigins: ['https://fixture.test'],
      actionPolicy: 'non_submitting',
      taskIntent: 'flow',
      writeScope: [],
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
        maxActionsPerCase: 10,
        maxActions: 100,
        maxModelCalls: 100,
        maxReproductions: 3,
        concurrency: 2,
        maxTotalTokens: 500000,
      },
    },
    budgetUsed: {
      activeSeconds: 0,
      actions: 0,
      modelCalls: 0,
      reproductions: 0,
      totalTokens: 0,
    },
  });
}

function emptySessionContext(targetUrl = 'https://fixture.test/orders') {
  return {
    session: parseContract('SessionReport', {
      objective: '验证订单明细页正常渲染',
      round: 1,
      status: 'reviewing',
      plan: '',
      caseIds: [],
      exploredUrls: [targetUrl],
      coverageGaps: [],
      summary: '',
      history: [],
    }),
    targetUrl,
    sources: [],
    observations: [],
    cases: [],
    findings: [],
    activeTasks: [],
    pendingExploreTargets: [],
    concurrency: 2,
  };
}

test('partial output disables control retries and outage deferral, preserving the original cause', async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p76-partial-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  for (const stage of ['plan', 'finalize']) {
    for (const [errorCode, requestResult] of [
      ['SERVICE_UNAVAILABLE', 'unavailable'],
      ['MODEL_TIMEOUT', 'timeout'],
      ['RATE_LIMITED', 'rate_limited'],
      ['VALIDATION_ERROR', 'malformed'],
      ['MODEL_OUTPUT_TRUNCATED', 'malformed'],
    ]) {
      const run = makeRun(randomUUID(), randomUUID(), stage);
      const task = {
        id: randomUUID(),
        runId: run.id,
        role: stage === 'plan' ? 'coordinator' : 'finalizer',
        attempt: 1,
      };
      const events = [];
      const runtime = {
        async claim() {
          return {
            task,
            fencingToken: 1,
            leaseToken: 'tok',
            contextVersion: 1,
          };
        },
        async heartbeat() {
          return { cancelRequested: false, contextVersion: 1 };
        },
        async work() {
          return {
            stage,
            task,
            run,
            targetUrl: run.targetUrl,
            contextId: randomUUID(),
            tlsPolicy: 'strict',
            session: emptySessionContext(run.targetUrl),
          };
        },
        async model() {
          events.push('model');
          return {
            errorCode,
            requestResult,
            receivedContent: true,
            data: null,
            rawOutput: 'partial-fixture-text',
          };
        },
        async deferModelOutage() {
          events.push('defer');
          return true;
        },
        async finish(_proof, result) {
          events.push(result);
        },
        async stop(_proof, reason, failure) {
          events.push({ reason, failure });
        },
      };
      const worker = new Worker({
        runtime,
        browser: { async close() {} },
        scratch,
        heartbeatMs: 5000,
      });
      assert.equal(await worker.once(), true);
      if (stage === 'plan') {
        assert.deepEqual(events, [
          'model',
          {
            reason: 'model_failure',
            failure: {
              code:
                errorCode === 'VALIDATION_ERROR' ? 'MODEL_FAILURE' : errorCode,
              outcome: 'partial_output',
            },
          },
        ]);
      } else {
        assert.equal(events.length, 2);
        assert.equal(events[1].stage, 'finalize');
        assert.match(events[1].conclusion.overview, /服务端/);
        assert.doesNotMatch(JSON.stringify(events), /partial-fixture-text/);
      }
    }
  }
});

test('planner 503 storm opens circuit, pauses/withholds queued runs without burning fatal retries, and resumes to completed after half-open recovery', async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p10-plan-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const projectId = randomUUID();
  const run1 = makeRun(projectId, randomUUID(), 'plan');
  const run2 = makeRun(projectId, randomUUID(), 'plan');
  let nowMs = Date.parse('2026-12-06T18:00:00.000Z');
  let provider503 = true;
  let consecutive503 = 0;
  let breakerState = 'closed';
  let cooldownUntilMs = 0;
  let probeTaskId = null;
  let stopCalls = 0;
  const stopCodes = [];
  const deferRequests = [];
  let run2ModelCalls = 0;

  const jobs = [
    {
      id: randomUUID(),
      run: run1,
      role: 'coordinator',
      stage: 'plan',
      status: 'queued',
      attempt: 1,
      fencingToken: 0,
      availableAtMs: nowMs,
      deferCount: 0,
      decisions: [],
    },
    {
      id: randomUUID(),
      run: run2,
      role: 'coordinator',
      stage: 'plan',
      status: 'queued',
      attempt: 1,
      fencingToken: 0,
      availableAtMs: nowMs,
      deferCount: 0,
      decisions: [],
    },
  ];

  const runtime = {
    async claim() {
      const candidate = jobs.find((j) => {
        if (j.status !== 'queued' || j.availableAtMs > nowMs) return false;
        if (breakerState !== 'closed' && cooldownUntilMs > nowMs) return false;
        if (breakerState === 'half_open' && probeTaskId && probeTaskId !== j.id)
          return false;
        return true;
      });
      if (!candidate) return null;
      candidate.status = 'running';
      candidate.fencingToken += 1;
      if (breakerState === 'open' && cooldownUntilMs <= nowMs) {
        breakerState = 'half_open';
        probeTaskId = candidate.id;
      }
      return {
        task: {
          id: candidate.id,
          runId: candidate.run.id,
          role: candidate.role,
        },
        fencingToken: candidate.fencingToken,
        leaseToken: 'tok',
        contextVersion: 1,
      };
    },
    async heartbeat() {
      return { cancelRequested: false };
    },
    async work(proof) {
      const job = jobs.find((j) => j.id === proof.taskId);
      return {
        stage: 'plan',
        task: { id: job.id, role: 'coordinator' },
        run: job.run,
        targetUrl: job.run.targetUrl,
        contextId: randomUUID(),
        tlsPolicy: 'strict',
        session: emptySessionContext(job.run.targetUrl),
      };
    },
    async model(proof) {
      const job = jobs.find((j) => j.id === proof.taskId);
      if (job.run.id === run2.id) run2ModelCalls += 1;
      if (provider503) {
        consecutive503 += 1;
        if (
          breakerState === 'half_open' ||
          consecutive503 >= CIRCUIT_FAILURE_THRESHOLD
        ) {
          breakerState = 'open';
          probeTaskId = null;
          cooldownUntilMs = nowMs + CIRCUIT_COOLDOWN_SECONDS[0] * 1000;
        }
        return {
          requestResult: 'unavailable',
          errorCode: 'SERVICE_UNAVAILABLE',
          providerStatus: 503,
          data: null,
        };
      }
      breakerState = 'closed';
      consecutive503 = 0;
      cooldownUntilMs = 0;
      probeTaskId = null;
      return {
        requestResult: 'ok',
        errorCode: null,
        data: {
          action: 'finish',
          rationale: '探索完成，进入总结收尾',
          cases: [],
          exploreTargets: [],
          coverageGaps: [],
        },
      };
    },
    async deferModelOutage(proof, failure) {
      deferRequests.push(failure.code);
      // The server pauses a task only once the breaker is open.
      if (breakerState === 'closed') return false;
      const job = jobs.find((j) => j.id === proof.taskId);
      job.deferCount += 1;
      job.status = 'queued';
      job.availableAtMs = Math.max(nowMs + 15_000, cooldownUntilMs);
      if (probeTaskId === job.id) probeTaskId = null;
      return true;
    },
    async finish(proof, result) {
      const job = jobs.find((j) => j.id === proof.taskId);
      job.status = 'succeeded';
      job.decisions.push(result.decision);
      job.run.status = 'completed';
      job.run.phase = 'finalize';
      job.run.terminationReason = 'normal';
      job.run.completion = 'complete';
    },
    async stop(proof, _reason, failure) {
      stopCalls += 1;
      stopCodes.push(failure?.code);
      // Ordinary plan retry (stopTask): a later attempt of the same round.
      const job = jobs.find((j) => j.id === proof.taskId);
      job.status = 'queued';
      job.attempt += 1;
      job.availableAtMs = nowMs + 20_000;
    },
  };

  const worker = new Worker({
    runtime,
    browser: { async close() {} },
    scratch,
    pollMs: 10,
    heartbeatMs: 5000,
  });

  // A single 503 is not an outage yet: the first two take the ordinary plan
  // retry path (stopTask), as before.
  await worker.once(); // run1 503 #1 -> breaker closed -> stop/retry
  await worker.once(); // run2 503 #2 -> breaker closed -> stop/retry
  assert.equal(breakerState, 'closed');
  assert.equal(stopCalls, 2);
  assert.deepEqual(stopCodes, ['SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE']);
  assert.equal(jobs[0].attempt, 2);
  assert.equal(jobs[1].attempt, 2);

  // The third consecutive 503 opens the breaker: that task is paused instead.
  nowMs += 21_000;
  await worker.once(); // run1 503 #3 -> breaker OPEN -> deferred
  assert.equal(breakerState, 'open');
  assert.equal(stopCalls, 2);
  assert.equal(jobs[0].deferCount, 1);
  assert.equal(jobs[0].attempt, 2, 'a paused plan does not use a plan attempt');
  assert.equal(run1.status, 'running');
  assert.equal(run2.status, 'running');

  // While breaker is open inside cooldown, claim returns false and 0 new model calls occur.
  nowMs += 20_000;
  const run2CallsBefore = run2ModelCalls;
  assert.equal(await worker.once(), false);
  assert.equal(run2ModelCalls, run2CallsBefore);

  // Cooldown expires and upstream recovers -> single-flight probe succeeds, closes breaker, and both runs complete.
  nowMs += 45_000;
  provider503 = false;
  assert.equal(await worker.once(), true);
  assert.equal(breakerState, 'closed');
  assert.equal(await worker.once(), true);

  assert.equal(run1.status, 'completed');
  assert.equal(run2.status, 'completed');
  assert.equal(run1.terminationReason, 'normal');
  assert.equal(run2.terminationReason, 'normal');
  assert.equal(stopCalls, 2);
  assert.ok(deferRequests.every((code) => code === 'SERVICE_UNAVAILABLE'));
});

async function executorOutageScenario(t, breakerOpen) {
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p10-browser-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const projectId = randomUUID();
  const runA = makeRun(projectId, randomUUID(), 'execute');
  const runB = makeRun(projectId, randomUUID(), 'execute');
  const caseAId = randomUUID();
  const caseBId = randomUUID();

  let activeBrowserSlots = 0;
  const maxBrowserSlots = 1;
  let closedSessions = 0;
  let profileADown = true;
  let reportBlockedCalls = 0;
  let finishCalls = 0;
  let stopCalls = 0;
  const stopFailures = [];
  const deferRequests = [];

  const makeCaseDef = (runId, caseId, title) =>
    parseContract('CaseDefinition', {
      id: caseId,
      runId,
      projectId,
      version: 1,
      title,
      summary: '检查订单明细标题可见',
      preconditions: [],
      outline: ['打开订单页'],
      criteria: [
        {
          id: 'heading_visible',
          kind: 'semantic',
          description: '页面显示订单明细标题',
          sourceKind: 'user_spec',
          sourceRef: 'brief:1',
        },
      ],
    });

  const tasks = [
    {
      id: randomUUID(),
      run: runA,
      caseDef: makeCaseDef(runA.id, caseAId, '故障档案用例 A'),
      profileHealthy: () => !profileADown,
      status: 'queued',
      attempt: 1,
      fencingToken: 0,
      verdictResults: null,
    },
    {
      id: randomUUID(),
      run: runB,
      caseDef: makeCaseDef(runB.id, caseBId, '健康档案用例 B'),
      profileHealthy: () => true,
      status: 'queued',
      attempt: 1,
      fencingToken: 0,
      verdictResults: null,
    },
  ];

  let seq = 0;
  const runtime = {
    async claim() {
      if (activeBrowserSlots >= maxBrowserSlots) return null;
      const task = tasks.find((item) => item.status === 'queued');
      if (!task) return null;
      task.status = 'running';
      task.fencingToken += 1;
      activeBrowserSlots += 1;
      return {
        task: { id: task.id, runId: task.run.id, role: 'executor' },
        fencingToken: task.fencingToken,
        leaseToken: 'tok',
        contextVersion: 1,
      };
    },
    async heartbeat() {
      return { cancelRequested: false };
    },
    async requireAnonymousOrInput() {
      return true;
    },
    async work(proof) {
      const task = tasks.find((item) => item.id === proof.taskId);
      return {
        stage: 'execute',
        task: { id: task.id, role: 'executor' },
        run: task.run,
        targetUrl: task.run.targetUrl,
        contextId: randomUUID(),
        tlsPolicy: 'strict',
        withoutSignIn: true,
        definition: task.caseDef,
      };
    },
    async grant(proof, call) {
      seq += 1;
      return {
        id: randomUUID(),
        call,
        reservation: { id: randomUUID(), requestId: randomUUID(), amount: {} },
        step: parseContract('Step', {
          id: randomUUID(),
          runId: tasks.find((item) => item.id === proof.taskId).run.id,
          taskId: proof.taskId,
          caseId: tasks.find((item) => item.id === proof.taskId).caseDef.id,
          seq,
          toolName: call.name,
          status: 'running',
          summary: 'grant',
          targetDescription: call.name,
          evidenceRefs: [],
          createdAt: '2026-12-06T18:00:00.000Z',
          finishedAt: null,
        }),
      };
    },
    async record() {},
    async upload(_proof, artifact) {
      return artifact;
    },
    async model(proof, _role, payload) {
      const task = tasks.find((item) => item.id === proof.taskId);
      if (!task.profileHealthy()) {
        return {
          requestResult: 'unavailable',
          errorCode: 'SERVICE_UNAVAILABLE',
          providerStatus: 503,
          data: null,
        };
      }
      const isReport = Array.isArray(payload.outputSchema?.required)
        ? payload.outputSchema.required.includes('bug')
        : false;
      if (isReport) {
        return {
          requestResult: 'ok',
          errorCode: null,
          data: {
            status: 'passed',
            summary: '订单明细标题已正常展示',
            verified: ['订单明细可见'],
            gaps: [],
            criteria: [
              {
                criterionId: 'heading_visible',
                result: 'passed',
                reason: '页面标题可见',
              },
            ],
            bug: null,
          },
        };
      }
      return {
        requestResult: 'ok',
        errorCode: null,
        data: { done: true, toolCalls: [] },
      };
    },
    async deferModelOutage(proof, failure) {
      deferRequests.push(failure.code);
      // The server pauses a task only after the breaker has opened.
      if (!breakerOpen) return false;
      const task = tasks.find((item) => item.id === proof.taskId);
      // Put paused task A behind queued healthy task B and release browser slot!
      task.status = 'paused_cooldown';
      activeBrowserSlots = Math.max(0, activeBrowserSlots - 1);
      return true;
    },
    async finish(proof, result, criterionResults) {
      const task = tasks.find((item) => item.id === proof.taskId);
      finishCalls += 1;
      if (result?.agentReport?.status === 'blocked') reportBlockedCalls += 1;
      task.status = 'succeeded';
      task.verdictResults = criterionResults;
      activeBrowserSlots = Math.max(0, activeBrowserSlots - 1);
    },
    async stop(_proof, reason, failure) {
      stopCalls += 1;
      stopFailures.push({ reason, failure });
    },
  };

  let snapVer = 0;
  const browser = {
    async createSession(cfg) {
      const dir = join(scratch, cfg.taskId);
      mkdirSync(dir, { recursive: true });
      let currentSnap = makeSnapshot(++snapVer);
      return {
        id: cfg.sessionId,
        activePageId: currentSnap.pageId,
        async getSnapshot() {
          return currentSnap;
        },
        async executeTool(call) {
          if (call.name === 'capture') {
            const imgPath = join(dir, `${randomUUID()}.png`);
            writeFileSync(imgPath, 'png');
            return {
              status: 'succeeded',
              reasonCode: null,
              data: parseContract('Artifact', {
                id: randomUUID(),
                projectId,
                runId: cfg.runId,
                kind: 'screenshot',
                status: 'available',
                bytes: 3,
                sha256: null,
                contentUrl: pathToFileURL(imgPath).href,
                redaction: 'not_needed',
                error: null,
                createdAt: '2026-12-06T18:00:00.000Z',
                taskId: cfg.taskId,
                stepId: null,
                caseId: null,
                snapshotId: null,
              }),
            };
          }
          currentSnap = makeSnapshot(++snapVer);
          return { status: 'succeeded', reasonCode: null, data: currentSnap };
        },
        async cancel() {},
        async close() {
          closedSessions += 1;
        },
      };
    },
    async close() {},
  };

  const worker = new Worker({
    runtime,
    browser,
    scratch,
    pollMs: 10,
    heartbeatMs: 5000,
  });

  if (!breakerOpen) {
    // A gateway-retried HTTP 503 is not retried again. With the breaker
    // closed nothing defers it, so only this case ends inconclusive.
    assert.equal(await worker.once(), true);
    assert.deepEqual(deferRequests, ['SERVICE_UNAVAILABLE']);
    assert.equal(reportBlockedCalls, 0);
    assert.equal(finishCalls, 1);
    assert.equal(closedSessions, 1);
    assert.equal(stopCalls, 0);
    return;
  }

  // 1) Task A runs on the sole browser slot, hits 503 on decide -> pauses, closes browser, and releases slot!
  assert.equal(await worker.once(), true);
  assert.equal(tasks[0].status, 'paused_cooldown');
  assert.equal(tasks[0].attempt, 1);
  assert.equal(activeBrowserSlots, 0, 'browser slot released immediately');
  assert.equal(closedSessions, 1, 'Chromium session closed on pause');
  assert.equal(
    reportBlockedCalls,
    0,
    'must not mark case blocked on transient 503',
  );
  assert.equal(stopCalls, 0);

  // 2) Healthy Task B immediately claims the freed browser slot and passes!
  assert.equal(await worker.once(), true);
  assert.equal(tasks[1].status, 'succeeded');
  assert.equal(tasks[1].verdictResults?.[0]?.result, 'passed');

  // 3) Profile A recovers -> Task A becomes claimable again and completes as passed!
  profileADown = false;
  tasks[0].status = 'queued';
  assert.equal(await worker.once(), true);
  assert.equal(tasks[0].status, 'succeeded');
  assert.equal(tasks[0].attempt, 1);
  assert.equal(tasks[0].verdictResults?.[0]?.result, 'passed');
  assert.equal(reportBlockedCalls, 0);
  assert.equal(stopCalls, 0);
}

test('in-flight browser executor hitting 503 after the breaker opened pauses, closes Chromium to free its slot, and resumes to passed after recovery', (t) =>
  executorOutageScenario(t, true));

test('in-flight browser executor with a gateway-retried HTTP 503 ends only its case inconclusive, not blocked and not the run', (t) =>
  executorOutageScenario(t, false));

test('finalizer encountering continuous 503 defers up to cap and finishes cleanly with deterministic server-evidence conclusion', async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p10-finalize-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const projectId = randomUUID();
  const run = makeRun(projectId, randomUUID(), 'finalize');
  const finalizerTaskId = randomUUID();
  const passedCaseId = randomUUID();
  const issueCaseId = randomUUID();

  const makeCaseRecord = (id, outcome) =>
    parseContract('CaseRecord', {
      definition: {
        id,
        projectId,
        runId: run.id,
        version: 1,
        title: `用例-${outcome}`,
        summary: '检查功能',
        preconditions: [],
        outline: ['打开首页'],
        criteria: [
          {
            id: 'c1',
            kind: 'semantic',
            description: '正常显示',
            sourceKind: 'user_spec',
            sourceRef: 'brief:1',
          },
        ],
      },
      verdict: {
        id: randomUUID(),
        caseId: id,
        attemptId: randomUUID(),
        status: outcome,
        summary: outcome === 'passed' ? '通过' : '发现缺陷',
        reasonCode: 'OBSERVED',
        criterionResults: [],
        verified: outcome === 'passed' ? ['正常显示'] : [],
        gaps: [],
        createdAt: '2026-12-06T18:00:00.000Z',
      },
      outcome,
    });

  const sessionCtx = {
    ...emptySessionContext(run.targetUrl),
    cases: [
      makeCaseRecord(passedCaseId, 'passed'),
      makeCaseRecord(issueCaseId, 'issue_found'),
    ],
    findings: [
      parseContract('Finding', {
        id: randomUUID(),
        runId: run.id,
        caseIds: [issueCaseId],
        kind: 'functional',
        status: 'confirmed',
        severity: 'high',
        title: '提交订单报错',
        expected: '成功提交',
        actual: '弹出系统异常',
        expectedSource: 'user_spec',
        reproSteps: ['打开订单页', '点击提交'],
        evidenceRefs: [randomUUID()],
        reproductionRef: randomUUID(),
        triageDisposition: 'open',
        version: 1,
      }),
    ],
  };

  let deferCount = 0;
  let finishedPayload = null;
  let stopCalls = 0;

  const runtime = {
    async claim() {
      if (finishedPayload) return null;
      return {
        task: { id: finalizerTaskId, runId: run.id, role: 'finalizer' },
        fencingToken: deferCount + 1,
        leaseToken: 'tok',
        contextVersion: 1,
      };
    },
    async heartbeat() {
      return { cancelRequested: false };
    },
    async work() {
      return {
        stage: 'finalize',
        task: { id: finalizerTaskId, role: 'finalizer' },
        run,
        targetUrl: run.targetUrl,
        contextId: randomUUID(),
        tlsPolicy: 'strict',
        session: sessionCtx,
      };
    },
    async model() {
      return {
        requestResult: 'unavailable',
        errorCode: 'SERVICE_UNAVAILABLE',
        providerStatus: 503,
        data: null,
      };
    },
    async deferModelOutage() {
      if (deferCount >= MAX_FINALIZER_OUTAGE_DEFERRALS) return false;
      deferCount += 1;
      return true;
    },
    async finish(_proof, result) {
      finishedPayload = result;
      run.status = 'completed';
      run.terminationReason = 'normal';
      run.completion = 'complete';
    },
    async stop() {
      stopCalls += 1;
    },
  };

  const worker = new Worker({
    runtime,
    browser: { async close() {} },
    scratch,
    pollMs: 10,
    heartbeatMs: 5000,
  });

  // Attempts 1 and 2 defer cleanly without finishing or stopping.
  for (let i = 1; i <= MAX_FINALIZER_OUTAGE_DEFERRALS; i += 1) {
    assert.equal(await worker.once(), true);
    assert.equal(deferCount, i);
    assert.equal(finishedPayload, null);
    assert.equal(stopCalls, 0);
  }

  // Attempt 3 hits deferral cap -> finishes with deterministic server-evidence conclusion!
  assert.equal(await worker.once(), true);
  assert.equal(stopCalls, 0);
  assert.ok(finishedPayload);
  assert.equal(finishedPayload.stage, 'finalize');
  assert.match(
    finishedPayload.conclusion.overview,
    /SERVICE_UNAVAILABLE.*已执行用例 2\/2 条（通过 1、发现问题 1.*记录缺陷 1 项/,
  );
  assert.equal(run.status, 'completed');
  assert.equal(run.terminationReason, 'normal');
  assert.equal(run.completion, 'complete');
});

test('self-signing session executor hitting SERVICE_UNAVAILABLE during sign-in defers instead of reporting fake AUTH_FAILED blocked verdict', async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p10-signin-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const projectId = randomUUID();
  const run = makeRun(projectId, randomUUID(), 'execute');
  const taskId = randomUUID();
  const caseId = randomUUID();
  let deferredCalls = 0;
  let finishedCalls = 0;
  let stopCalls = 0;

  const runtime = {
    async claim() {
      return {
        task: { id: taskId, runId: run.id, role: 'executor' },
        fencingToken: 1,
        leaseToken: 'tok',
        contextVersion: 1,
      };
    },
    async heartbeat() {
      return { cancelRequested: false };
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
        definition: parseContract('CaseDefinition', {
          id: caseId,
          runId: run.id,
          projectId,
          version: 1,
          title: '需登录订单页检查',
          summary: '登录后检查订单',
          preconditions: ['测试账号可用'],
          outline: ['打开订单页'],
          criteria: [
            {
              id: 'orders_loaded',
              kind: 'semantic',
              description: '显示订单列表',
              sourceKind: 'user_spec',
              sourceRef: 'brief:1',
            },
          ],
        }),
      };
    },
    async authProfile() {
      const err = new Error('SERVICE_UNAVAILABLE');
      Object.setPrototypeOf(
        err,
        (await import('@localqa/storage')).StorageError.prototype,
      );
      err.code = 'SERVICE_UNAVAILABLE';
      throw err;
    },
    async deferModelOutage(_proof, failure) {
      assert.equal(failure.code, 'SERVICE_UNAVAILABLE');
      deferredCalls += 1;
      return true;
    },
    async finish() {
      finishedCalls += 1;
    },
    async stop() {
      stopCalls += 1;
    },
  };

  const worker = new Worker({
    runtime,
    browser: { async close() {} },
    scratch,
    pollMs: 10,
    heartbeatMs: 5000,
  });

  assert.equal(await worker.once(), true);
  assert.equal(deferredCalls, 1);
  assert.equal(
    finishedCalls,
    0,
    'must not record a permanent AUTH_FAILED blocked verdict on transient 503',
  );
  assert.equal(stopCalls, 0);
});

test('finalizer persistence VALIDATION_ERROR falls back to deterministic server evidence', async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-finalize-validation-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const projectId = randomUUID();
  const run = makeRun(projectId, randomUUID(), 'finalize');
  const taskId = randomUUID();
  let claimed = false;
  let finishes = 0;
  let finished;
  const runtime = {
    async claim() {
      if (claimed) return null;
      claimed = true;
      return {
        task: { id: taskId, runId: run.id, role: 'finalizer' },
        fencingToken: 1,
        leaseToken: 'tok',
        contextVersion: 1,
      };
    },
    async heartbeat() {
      return { cancelRequested: false };
    },
    async work() {
      return {
        stage: 'finalize',
        task: { id: taskId, role: 'finalizer', attempt: 1 },
        run,
        targetUrl: run.targetUrl,
        contextId: randomUUID(),
        tlsPolicy: 'strict',
        session: emptySessionContext(run.targetUrl),
      };
    },
    async model() {
      return {
        requestResult: 'ok',
        errorCode: null,
        data: {
          overview: '总结已完成',
          caseComments: [{ caseId: randomUUID(), comment: '幻觉用例' }],
          coverageGaps: [],
        },
      };
    },
    async finish(_proof, result) {
      finishes += 1;
      if (finishes === 1) throw new StorageError('VALIDATION_ERROR');
      finished = result;
    },
    async stop(_proof, reason, failure) {
      assert.fail(`unexpected finalizer stop: ${reason}/${failure?.code}`);
    },
  };
  const worker = new Worker({
    runtime,
    browser: { async close() {} },
    scratch,
    pollMs: 10,
    heartbeatMs: 5000,
  });
  assert.equal(await worker.once(), true);
  assert.equal(finishes, 2);
  assert.ok(finished.conclusion);
  assert.match(
    finished.conclusion.overview,
    /模型服务异常（VALIDATION_ERROR）/u,
  );
  assert.deepEqual(finished.conclusion.caseComments, []);
});

test('finalizer keeps other stop reasons, but turns an exhausted MODEL_TIMEOUT into a deterministic evidence summary', async (t) => {
  for (const errorCode of [
    'MODEL_BILLING_REQUIRED',
    'MODEL_NOT_CONFIGURED',
    'MODEL_TIMEOUT',
    'RATE_LIMITED',
  ]) {
    const scratch = mkdtempSync(join(tmpdir(), 'localqa-p10-final-err-'));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const projectId = randomUUID();
    const run = makeRun(projectId, randomUUID(), 'finalize');
    const taskId = randomUUID();
    let claimed = false;
    let finished = null;
    const stops = [];
    const deferRequests = [];
    const runtime = {
      async claim() {
        if (claimed) return null;
        claimed = true;
        return {
          task: { id: taskId, runId: run.id, role: 'finalizer' },
          fencingToken: 1,
          leaseToken: 'tok',
          contextVersion: 1,
        };
      },
      async heartbeat() {
        return { cancelRequested: false };
      },
      async work() {
        return {
          stage: 'finalize',
          task: {
            id: taskId,
            role: 'finalizer',
            attempt: errorCode === 'MODEL_TIMEOUT' ? PLAN_ATTEMPT_LIMIT : 1,
          },
          run,
          targetUrl: run.targetUrl,
          contextId: randomUUID(),
          tlsPolicy: 'strict',
          session: emptySessionContext(run.targetUrl),
        };
      },
      async model() {
        return {
          requestResult:
            errorCode === 'MODEL_TIMEOUT' ? 'timeout' : 'unavailable',
          errorCode,
          data: null,
        };
      },
      async deferModelOutage(_proof, failure) {
        deferRequests.push(failure.code);
        return true;
      },
      async finish(_proof, result) {
        finished = result;
      },
      async stop(_proof, reason, failure) {
        stops.push({ reason, code: failure?.code });
      },
    };
    const worker = new Worker({
      runtime,
      browser: { async close() {} },
      scratch,
      pollMs: 10,
      heartbeatMs: 5000,
    });
    assert.equal(await worker.once(), true);
    assert.deepEqual(deferRequests, [], errorCode);
    if (errorCode === 'MODEL_TIMEOUT') {
      assert.ok(finished?.conclusion);
      assert.match(
        finished.conclusion.overview,
        /模型服务异常（MODEL_TIMEOUT）/u,
      );
      assert.deepEqual(stops, []);
    } else {
      assert.equal(finished, null, errorCode);
      assert.deepEqual(stops, [{ reason: 'model_failure', code: errorCode }]);
    }
  }
});
