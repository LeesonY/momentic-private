import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseContract } from '@localqa/contracts';
import { DomainError } from '@localqa/domain';
import { StorageError } from '@localqa/storage';
import { evidenceScreenshotMissingNote, Worker } from '../dist/index.js';

const pageId = '22222222-2222-4222-8222-222222222222';
let snapSeed = 0;

function makeSnapshot(extraText = '查询结果已更新') {
  snapSeed += 1;
  return parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId,
    frameIds: ['main'],
    displayUrl: 'http://fixture.local/orders',
    title: '订单列表',
    responseStatus: 200,
    capturedAt: new Date(Date.UTC(2026, 11, 9, 0, 0, snapSeed)).toISOString(),
    stateVersion: snapSeed,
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
        bounds: { left: 0, top: 0, width: 120, height: 36 },
      },
      {
        nodeId: 'main_text_1',
        frameId: 'main',
        role: 'statictext',
        name: extraText,
        text: extraText,
        visible: true,
        enabled: true,
        bounds: { left: 0, top: 48, width: 240, height: 24 },
      },
    ],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  });
}

function makeDefinition(ids) {
  return parseContract('CaseDefinition', {
    id: ids.case,
    runId: ids.run,
    projectId: ids.project,
    version: 1,
    title: '订单列表查询验证',
    summary: '点击查询按钮后应展示查询结果',
    preconditions: [],
    outline: ['打开订单页', '点击查询按钮', '确认结果已更新'],
    criteria: [
      {
        id: 'orders_updated',
        kind: 'semantic',
        description: '点击查询后页面显示查询结果已更新',
        sourceKind: 'user_spec',
        sourceRef: 'brief:1',
      },
    ],
    requiresLogin: false,
  });
}

function makeFinding(ids) {
  return parseContract('Finding', {
    id: randomUUID(),
    runId: ids.run,
    caseIds: [ids.case],
    kind: 'functional',
    status: 'suspected',
    title: '点击查询后列表未更新',
    severity: 'medium',
    expected: '页面显示最新订单结果',
    actual: '页面仍保持旧数据',
    expectedSource: 'user_spec',
    reproSteps: ['打开订单页', '点击查询按钮'],
    evidenceRefs: [],
    reproductionRef: null,
    triageDisposition: 'open',
    version: 1,
  });
}

function makeScreenshotResult(ids, scratch, filename) {
  const path = join(scratch, ids.task, filename);
  writeFileSync(path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  return {
    status: 'succeeded',
    reasonCode: null,
    data: {
      id: randomUUID(),
      projectId: ids.project,
      runId: ids.run,
      kind: 'screenshot',
      status: 'available',
      bytes: 8,
      sha256: null,
      contentUrl: pathToFileURL(path).href,
      redaction: 'applied',
      error: null,
      createdAt: new Date().toISOString(),
      taskId: ids.task,
      stepId: null,
      caseId: ids.case,
      snapshotId: null,
    },
  };
}

function makeRecordingPayload({ withRrweb = true } = {}) {
  return {
    status: 'available',
    error: null,
    notes: [],
    startedAt: '2026-12-09T22:00:00.000Z',
    endedAt: '2026-12-09T22:00:05.000Z',
    viewport: { width: 1280, height: 720 },
    events: withRrweb
      ? [{ type: 2, timestamp: 1733781600000, data: { node: {} } }]
      : [],
    consoleEntries: [{ level: 'info', text: 'ready', ts: 1733781600100 }],
    networkEntries: [
      { method: 'GET', url: 'http://fixture.local/orders', status: 200 },
    ],
    assets: { urls: [], files: [] },
  };
}

async function runCaptureFallbackScenario({
  role = 'executor',
  priorCapture = false,
  reportStatus = 'passed',
  liveness = { connected: true, pagesClosed: false },
  recording = makeRecordingPayload({ withRrweb: true }),
  failUploadKinds = [],
  onFinalCapture,
  signal,
}) {
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
    case: randomUUID(),
  };
  const definition = makeDefinition(ids);
  const finding = role === 'reproducer' ? makeFinding(ids) : undefined;
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p30-capture-'));
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));

  const entrySnap = makeSnapshot('初始订单列表');
  const afterClickSnap = makeSnapshot('查询结果已更新');
  const finalObsSnap = makeSnapshot('查询结果已更新（结案观察）');
  const snapshotIds = new Set([
    entrySnap.snapshotId,
    afterClickSnap.snapshotId,
    finalObsSnap.snapshotId,
  ]);

  const timeline = [];
  const uploadedArtifacts = [];
  const finishes = [];
  const stops = [];
  const modelPayloads = [];
  let seq = 0;
  let decideRound = 0;
  let captureCount = 0;

  const runtime = {
    async claim(seconds) {
      return {
        task: { id: ids.task, role },
        fencingToken: 1,
        leaseToken: 'lease-1',
        leaseUntil: new Date(Date.now() + seconds * 1000).toISOString(),
        contextVersion: 1,
      };
    },
    async work() {
      return {
        stage: role === 'reproducer' ? 'reproduce' : 'execute',
        task: { id: ids.task, role },
        definition,
        ...(finding ? { finding } : {}),
        targetUrl: 'http://fixture.local/orders',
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
    async heartbeat(proof, seconds) {
      return {
        leaseUntil: new Date(Date.now() + seconds * 1000).toISOString(),
        cancelRequested: false,
        contextVersion: proof.contextVersion,
      };
    },
    async grant(_proof, call) {
      seq += 1;
      if (call.name === 'capture' && onFinalCapture?.throwAtGrant) {
        const isFinal = !priorCapture || captureCount >= 1;
        if (isFinal) throw onFinalCapture.throwAtGrant();
      }
      return { step: { id: randomUUID(), seq } };
    },
    async record() {},
    async upload(_proof, input) {
      if (failUploadKinds.includes(input.kind)) {
        throw new Error(`simulated ${input.kind} upload failure`);
      }
      const saved = { ...input, id: input.id ?? randomUUID() };
      uploadedArtifacts.push(saved);
      timeline.push(`upload:${saved.kind}`);
      return saved;
    },
    async model(_proof, _role, payload) {
      modelPayloads.push(payload);
      const schema = payload.outputSchema ?? {};
      if (Array.isArray(schema.required) && schema.required.includes('bug')) {
        timeline.push('agentReport');
        return {
          requestResult: 'ok',
          data:
            reportStatus === 'issue_found'
              ? {
                  status: 'issue_found',
                  summary: '点击查询后页面行为与预期不符。',
                  verified: [],
                  gaps: [],
                  criteria: [
                    {
                      criterionId: 'orders_updated',
                      result: 'failed',
                      reason: '结果未按预期更新',
                    },
                  ],
                  bug: {
                    title: '点击查询后列表未更新',
                    severity: 'medium',
                    expected: '页面显示最新订单结果',
                    actual: '页面仍保持旧数据',
                    reproSteps: ['打开订单页', '点击查询按钮'],
                  },
                }
              : {
                  status: 'passed',
                  summary: '点击查询后页面正确展示了最新结果。',
                  verified: ['查询结果已更新'],
                  gaps: [],
                  criteria: [
                    {
                      criterionId: 'orders_updated',
                      result: 'passed',
                      reason: '页面显示查询结果已更新',
                    },
                  ],
                  bug: null,
                },
        };
      }
      decideRound += 1;
      if (decideRound === 1) {
        const calls = [
          {
            name: 'click',
            args: {
              target: {
                snapshotId: entrySnap.snapshotId,
                pageId,
                nodeId: 'main_node_0',
                frameId: 'main',
              },
            },
          },
        ];
        if (priorCapture) {
          // Taken before the last step, so the closing screenshot is still due.
          calls.unshift({
            name: 'capture',
            args: { pageId, reason: 'mid-case screenshot' },
          });
        }
        return { requestResult: 'ok', data: { done: false, toolCalls: calls } };
      }
      return { requestResult: 'ok', data: { done: true, toolCalls: [] } };
    },
    async finish(_proof, result, results, reason) {
      timeline.push('finish');
      finishes.push({ result, results, reason });
    },
    async stop(_proof, reason, failure) {
      timeline.push(`stop:${failure?.code ?? reason}`);
      stops.push({ reason, failure });
    },
  };

  const browser = {
    async createSession() {
      return {
        id: ids.context,
        activePageId: pageId,
        getContext: () => ({
          browser: () => ({ isConnected: () => liveness.connected }),
          pages: () => [{ isClosed: () => liveness.pagesClosed }],
        }),
        getPageById() {
          return undefined;
        },
        async getRecording() {
          return recording;
        },
        async executeTool(call) {
          timeline.push(`tool:${call.name}`);
          if (call.name === 'navigate') {
            return { status: 'succeeded', reasonCode: null, data: entrySnap };
          }
          if (call.name === 'click') {
            return {
              status: 'succeeded',
              reasonCode: null,
              data: afterClickSnap,
            };
          }
          if (call.name === 'observe') {
            return {
              status: 'succeeded',
              reasonCode: null,
              data: finalObsSnap,
            };
          }
          if (call.name === 'capture') {
            captureCount += 1;
            if (priorCapture && captureCount === 1) {
              return makeScreenshotResult(ids, scratch, 'prior.png');
            }
            if (typeof onFinalCapture === 'function') {
              return onFinalCapture(call);
            }
            return {
              status: 'failed',
              reasonCode: 'CAPTURE_FAILED',
              data: null,
            };
          }
          assert.fail(`unexpected tool call: ${call.name}`);
        },
        async cancel() {},
        async close() {},
      };
    },
    async close() {},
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
      ids,
      timeline,
      uploadedArtifacts,
      finishes,
      stops,
      modelPayloads,
      warnings,
      snapshotIds,
    };
  } finally {
    console.warn = originalWarn;
    rmSync(scratch, { recursive: true, force: true });
  }
}

function assertOwnedEvidenceSatisfied(scenario, criterionResults) {
  const owned = new Set(
    scenario.uploadedArtifacts
      .filter(
        (artifact) =>
          artifact.projectId === scenario.ids.project &&
          artifact.runId === scenario.ids.run &&
          artifact.taskId === scenario.ids.task &&
          ['available', 'degraded'].includes(artifact.status) &&
          ['applied', 'not_needed'].includes(artifact.redaction),
      )
      .map((artifact) => artifact.id),
  );
  for (const entry of criterionResults) {
    assert.ok(
      entry.evidenceRefs.length > 0,
      'passed criterion must carry non-empty owned evidenceRefs',
    );
    for (const ref of entry.evidenceRefs) {
      assert.equal(
        scenario.snapshotIds.has(ref),
        false,
        'snapshotId must never leak into artifact evidenceRefs',
      );
      assert.equal(
        owned.has(ref),
        true,
        `evidenceRef ${ref} must exist in task owned artifacts`,
      );
    }
  }
}

test('P30 P1-2: final capture CAPTURE_FAILED on live browser with 0 prior screenshots degrades cleanly using rrwebArtifactId and preserves passed verdict', async () => {
  const res = await runCaptureFallbackScenario({
    priorCapture: false,
    reportStatus: 'passed',
  });

  assert.equal(res.stops.length, 0);
  assert.equal(res.finishes.length, 1);
  const { result, results, reason } = res.finishes[0];
  assert.equal(reason, undefined);
  assert.equal(result.agentReport.status, 'passed');

  // Verify exact order: capture failed -> final_observation -> agentReport -> recording uploads -> finish
  assert.ok(res.timeline.indexOf('tool:capture') >= 0);
  assert.ok(
    res.timeline.indexOf('tool:observe') > res.timeline.indexOf('tool:capture'),
    'final_observation must still execute after degraded capture',
  );
  assert.ok(
    res.timeline.indexOf('agentReport') > res.timeline.indexOf('tool:observe'),
    'agentReport must execute after final_observation',
  );
  assert.ok(
    res.timeline.indexOf('upload:rrweb') < res.timeline.indexOf('finish'),
    'recordingForFinish() must persist artifacts before finishTask()',
  );

  // Report context passed to model & final report gaps both document missing screenshot.
  const reportInput = JSON.parse(
    res.modelPayloads.at(-1).messages.at(-1).content[0].text,
  );
  assert.equal(reportInput.evidenceScreenshotMissing?.code, 'CAPTURE_FAILED');
  assert.match(
    reportInput.evidenceScreenshotMissing?.note ?? '',
    /证据截图缺失/,
  );
  assert.ok(
    result.agentReport.gaps.includes(
      evidenceScreenshotMissingNote('CAPTURE_FAILED'),
    ),
    'report.gaps must include deterministic 证据截图缺失 note',
  );

  // Fallback evidence uses rrwebArtifactId and passes core.ts ownedEvidence validation.
  const rrwebId = result.taskRecording?.rrwebArtifactId;
  assert.ok(rrwebId, 'rrwebArtifactId must be present');
  assert.deepEqual(result.evidenceScreenshotMissing, {
    code: 'CAPTURE_FAILED',
    note: evidenceScreenshotMissingNote('CAPTURE_FAILED'),
    fallbackEvidenceKind: 'rrweb',
    fallbackEvidenceRef: rrwebId,
  });
  assert.deepEqual(results[0].evidenceRefs, [rrwebId]);
  assertOwnedEvidenceSatisfied(res, results);

  const degradedLog = res.warnings
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .find((entry) => entry?.event === 'worker.case.capture_degraded');
  assert.ok(degradedLog);
  assert.equal(degradedLog.code, 'CAPTURE_FAILED');
  assert.equal(degradedLog.hasPriorScreenshot, false);
});

test('P30 P1-2: final capture CAPTURE_FAILED with prior screenshot prefers prior screenshot artifact and preserves issue_found verdict', async () => {
  const res = await runCaptureFallbackScenario({
    priorCapture: true,
    reportStatus: 'issue_found',
  });

  assert.equal(res.stops.length, 0);
  assert.equal(res.finishes.length, 1);
  const { result, results } = res.finishes[0];
  assert.equal(result.agentReport.status, 'issue_found');
  assert.ok(
    result.agentReport.gaps.includes(
      evidenceScreenshotMissingNote('CAPTURE_FAILED'),
    ),
  );

  const priorScreenshot = res.uploadedArtifacts.find(
    (artifact) => artifact.kind === 'screenshot',
  );
  assert.ok(
    priorScreenshot,
    'prior screenshot artifact must have been uploaded',
  );
  assert.deepEqual(result.evidenceScreenshotMissing, {
    code: 'CAPTURE_FAILED',
    note: evidenceScreenshotMissingNote('CAPTURE_FAILED'),
    fallbackEvidenceKind: 'prior_screenshot',
    fallbackEvidenceRef: priorScreenshot.id,
  });
  assert.deepEqual(results[0].evidenceRefs, [priorScreenshot.id]);
  assertOwnedEvidenceSatisfied(res, results);

  const degradedLog = res.warnings
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .find((entry) => entry?.event === 'worker.case.capture_degraded');
  assert.equal(degradedLog?.hasPriorScreenshot, true);
});

test('P30 P1-2: fallback evidence chain degrades rrweb -> console -> network -> none cleanly without leaking snapshotIds', async () => {
  // 1. No rrweb events -> falls back to consoleArtifactId
  const consoleRes = await runCaptureFallbackScenario({
    priorCapture: false,
    recording: makeRecordingPayload({ withRrweb: false }),
  });
  assert.equal(consoleRes.finishes.length, 1);
  const consoleId =
    consoleRes.finishes[0].result.taskRecording?.consoleArtifactId;
  assert.ok(consoleId);
  assert.equal(
    consoleRes.finishes[0].result.evidenceScreenshotMissing
      .fallbackEvidenceKind,
    'console',
  );
  assert.deepEqual(consoleRes.finishes[0].results[0].evidenceRefs, [consoleId]);
  assertOwnedEvidenceSatisfied(consoleRes, consoleRes.finishes[0].results);

  // 2. No rrweb + console upload fails -> falls back to networkArtifactId
  const networkRes = await runCaptureFallbackScenario({
    priorCapture: false,
    recording: makeRecordingPayload({ withRrweb: false }),
    failUploadKinds: ['console'],
  });
  assert.equal(networkRes.finishes.length, 1);
  const networkId =
    networkRes.finishes[0].result.taskRecording?.networkArtifactId;
  assert.ok(networkId);
  assert.equal(
    networkRes.finishes[0].result.evidenceScreenshotMissing
      .fallbackEvidenceKind,
    'network',
  );
  assert.deepEqual(networkRes.finishes[0].results[0].evidenceRefs, [networkId]);
  assertOwnedEvidenceSatisfied(networkRes, networkRes.finishes[0].results);

  // 3. No recording at all -> empty evidenceRefs (never undefined or snapshotId)
  const noneRes = await runCaptureFallbackScenario({
    priorCapture: false,
    recording: null,
  });
  assert.equal(noneRes.finishes.length, 1);
  assert.equal(
    noneRes.finishes[0].result.evidenceScreenshotMissing.fallbackEvidenceKind,
    'none',
  );
  assert.equal(
    noneRes.finishes[0].result.evidenceScreenshotMissing.fallbackEvidenceRef,
    null,
  );
  assert.deepEqual(noneRes.finishes[0].results[0].evidenceRefs, []);
});

test('P30 P1-2: reproducer final capture CAPTURE_FAILED also degrades cleanly instead of blocking reproduction', async () => {
  const res = await runCaptureFallbackScenario({
    role: 'reproducer',
    priorCapture: false,
    reportStatus: 'issue_found',
  });
  assert.equal(res.stops.length, 0);
  assert.equal(res.finishes.length, 1);
  const { result, results } = res.finishes[0];
  assert.equal(result.agentReport.status, 'issue_found');
  assert.ok(
    result.agentReport.gaps.includes(
      evidenceScreenshotMissingNote('CAPTURE_FAILED'),
    ),
  );
  assert.deepEqual(results[0].evidenceRefs, [
    result.taskRecording.rrwebArtifactId,
  ]);
  assertOwnedEvidenceSatisfied(res, results);
});

test('P30 P1-2: real browser crash (BROWSER_UNAVAILABLE) during final capture propagates as crash stop and is never swallowed', async () => {
  const liveness = { connected: true, pagesClosed: false };
  const res = await runCaptureFallbackScenario({
    liveness,
    onFinalCapture() {
      liveness.connected = false;
      return {
        status: 'failed',
        reasonCode: 'BROWSER_UNAVAILABLE',
        data: null,
      };
    },
  });

  assert.equal(
    res.finishes.length,
    0,
    'crashed browser must NOT call finish()',
  );
  assert.equal(res.stops.length, 1);
  assert.equal(res.stops[0].reason, 'worker_failure');
  assert.equal(res.stops[0].failure?.code, 'BROWSER_UNAVAILABLE');
  assert.equal(
    res.warnings.some((line) => line.includes('worker.case.capture_degraded')),
    false,
  );
});

test('P30 P1-2: dead browser returning CAPTURE_FAILED is NOT degraded', async () => {
  const liveness = { connected: true, pagesClosed: false };
  const res = await runCaptureFallbackScenario({
    liveness,
    onFinalCapture() {
      liveness.connected = false;
      return {
        status: 'failed',
        reasonCode: 'CAPTURE_FAILED',
        data: null,
      };
    },
  });

  assert.equal(
    res.warnings.some((line) => line.includes('worker.case.capture_degraded')),
    false,
    'disconnected browser must never degrade CAPTURE_FAILED',
  );
  assert.equal(res.finishes.length, 1);
  assert.equal(res.finishes[0].result.agentReport.status, 'blocked');
  assert.equal(res.finishes[0].reason, 'CAPTURE_FAILED');
});

test('P30 P1-2: fatal/lifecycle/policy errors (CANCELLED, LEASE_EXPIRED, BUDGET_EXCEEDED, TARGET_NOT_ALLOWED) during final capture are never swallowed', async () => {
  // 1. CANCELLED via AbortSignal
  {
    const controller = new AbortController();
    const res = await runCaptureFallbackScenario({
      signal: controller.signal,
      onFinalCapture() {
        controller.abort('TEST_CANCEL');
        return {
          status: 'cancelled',
          reasonCode: 'CANCELLED',
          data: null,
        };
      },
    });
    assert.equal(res.finishes.length, 0);
    assert.equal(res.stops.length, 1);
    assert.equal(res.stops[0].failure?.code, 'CANCELLED');
    assert.equal(
      res.warnings.some((line) =>
        line.includes('worker.case.capture_degraded'),
      ),
      false,
    );
  }

  // 2. LEASE_EXPIRED
  {
    const res = await runCaptureFallbackScenario({
      onFinalCapture: {
        throwAtGrant: () => new StorageError('LEASE_EXPIRED'),
      },
    });
    assert.equal(res.finishes.length, 0);
    assert.equal(res.stops.length, 1);
    assert.equal(res.stops[0].failure?.code, 'LEASE_EXPIRED');
    assert.equal(
      res.warnings.some((line) =>
        line.includes('worker.case.capture_degraded'),
      ),
      false,
    );
  }

  // 3. BUDGET_EXCEEDED
  {
    const res = await runCaptureFallbackScenario({
      onFinalCapture: {
        throwAtGrant: () => new DomainError('BUDGET_EXCEEDED'),
      },
    });
    assert.equal(res.finishes.length, 0);
    assert.equal(res.stops.length, 1);
    assert.equal(res.stops[0].failure?.code, 'BUDGET_EXCEEDED');
    assert.equal(
      res.warnings.some((line) =>
        line.includes('worker.case.capture_degraded'),
      ),
      false,
    );
  }

  // 4. TARGET_NOT_ALLOWED (P28 F3 cross-origin drift denial must not degrade as missing screenshot)
  {
    const res = await runCaptureFallbackScenario({
      onFinalCapture() {
        return {
          status: 'denied',
          reasonCode: 'TARGET_NOT_ALLOWED',
          data: null,
        };
      },
    });
    assert.equal(
      res.warnings.some((line) =>
        line.includes('worker.case.capture_degraded'),
      ),
      false,
    );
    assert.equal(res.finishes.length, 1);
    assert.equal(res.finishes[0].result.agentReport.status, 'blocked');
    assert.equal(res.finishes[0].reason, 'TARGET_NOT_ALLOWED');
  }
});
