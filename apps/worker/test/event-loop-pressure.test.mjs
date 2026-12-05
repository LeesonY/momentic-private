// Pure Node stress probe for synchronous Worker/model-input preparation. It uses
// synthetic maximum-size snapshots/trails only; no browser, network or database.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import { estimateTokens, redactMessages } from '@localqa/model-gateway';
import {
  Worker,
  actionObservation,
  compactObservation,
} from '../dist/index.js';
import { focusChange, textChanges } from '../dist/observation-text-diff.js';

const PAGE_ID = '22222222-2222-4222-8222-222222222222';
const MAX_SYNC_MS = 1000;
const timed = (work) => {
  const started = performance.now();
  const value = work();
  return { value, ms: performance.now() - started };
};
const expectUnderSecond = (label, elapsed) => {
  assert.ok(
    elapsed < MAX_SYNC_MS,
    `${label} took ${elapsed.toFixed(1)}ms (limit ${MAX_SYNC_MS}ms)`,
  );
};
const node = (index, override = {}) => ({
  nodeId: `main_node_${index}`,
  frameId: 'main',
  role: index % 5 === 0 ? 'paragraph' : 'button',
  name: `按钮 ${index} ${'重复页面说明='.repeat(70)}`,
  text: `页面内容 ${'合成字符'.repeat(350)}`,
  visible: true,
  enabled: true,
  bounds: { left: 0, top: 0, width: 100, height: 30 },
  ...override,
});

function snapshot(nodeCount, stateVersion = 1) {
  return {
    snapshotId: randomUUID(),
    pageId: PAGE_ID,
    frameIds: ['main'],
    displayUrl: 'https://fixture.test/report/list',
    title: '合成压力页面',
    responseStatus: 200,
    capturedAt: new Date().toISOString(),
    stateVersion,
    viewport: { width: 1280, height: 720 },
    nodes: Array.from({ length: nodeCount }, (_, index) =>
      node(index, index === nodeCount - 1 ? { focused: true } : {}),
    ),
    screenshotRef: null,
    networkSummary: Array.from({ length: 100 }, (_, index) => ({
      at: new Date().toISOString(),
      method: 'GET',
      url: `https://fixture.test/api/${index}?filter=${'q'.repeat(400)}`,
      resourceType: 'fetch',
      status: 200,
      failed: false,
      durationMs: 12,
      summary: `[200] GET ${'network-summary '.repeat(55)}`,
    })),
    consoleSummary: Array.from(
      { length: 50 },
      (_, index) => `[warn] ${'console-summary '.repeat(55)}${index}`,
    ),
    truncated: nodeCount > 1000,
    redacted: true,
  };
}

function caseAndFinding() {
  const runId = randomUUID();
  const projectId = randomUUID();
  const caseId = randomUUID();
  const outline = Array.from(
    { length: 30 },
    (_, index) => `步骤 ${index} ${'流程说明'.repeat(300)}`,
  );
  const definition = parseContract('CaseDefinition', {
    id: caseId,
    runId,
    projectId,
    version: 1,
    title: 'Synthetic long report',
    summary: '用例摘要 '.repeat(300),
    preconditions: Array.from(
      { length: 20 },
      (_, index) => `前置 ${index} ${'条件'.repeat(300)}`,
    ),
    outline,
    criteria: Array.from({ length: 20 }, (_, index) => ({
      id: `criterion_${index}`,
      kind: 'semantic',
      description: `验收条件 ${index} ${'业务说明'.repeat(450)}`,
      sourceKind: 'inferred',
      sourceRef: 'perf:synthetic',
    })),
  });
  const finding = parseContract('Finding', {
    id: randomUUID(),
    runId,
    caseIds: [caseId],
    kind: 'functional',
    status: 'suspected',
    title: 'Synthetic finding',
    severity: 'medium',
    expected: 'E'.repeat(1800),
    actual: 'A'.repeat(1800),
    expectedSource: 'inferred',
    reproSteps: outline,
    evidenceRefs: [],
    reproductionRef: null,
    triageDisposition: 'open',
    version: 1,
  });
  return { definition, finding };
}

test('large synchronous observations, report compaction and redaction stay below one second', async (t) => {
  const before = snapshot(1000, 1);
  const after = snapshot(1000, 2);
  const overLimitStressSnapshot = snapshot(3000, 3);
  const trail = Array.from({ length: 30 }, (_, index) => ({
    action: index % 2 ? 'click' : 'observe',
    phase: index === 0 ? 'initial_observation' : undefined,
    executed: true,
    seq: index + 1,
    target: `button ${index} ${'目标'.repeat(45)}`,
    textChanges: `变化 ${index} ${'字段内容'.repeat(200)}`,
    focusChange: `控件${index} → 控件${index + 1} ${'焦点'.repeat(60)}`,
  }));
  const options = [
    [
      'actionObservation 1000-node validated-size snapshot',
      () => actionObservation(after),
    ],
    [
      'compactObservation 1000-node validated-size snapshot',
      () => compactObservation(after),
    ],
    [
      'actionObservation 3000-node defensive stress snapshot',
      () => actionObservation(overLimitStressSnapshot),
    ],
    [
      'textChanges for 1000-node before/after snapshots',
      () => textChanges(before, after),
    ],
    [
      'focusChange for 1000-node before/after snapshots',
      () => focusChange(before, after),
    ],
    [
      '30 action-trail projections',
      () => trail.map((entry) => actionObservation(after, null, null, false)),
    ],
  ];
  const timings = {};
  for (const [label, work] of options) {
    const samples = [];
    for (let iteration = 0; iteration < 3; iteration++) {
      const result = timed(work);
      samples.push(result.ms);
      assert.notEqual(result.value, undefined);
    }
    const max = Math.max(...samples);
    timings[label] = Number(max.toFixed(1));
    expectUnderSecond(label, max);
  }

  const observationText = JSON.stringify({
    observation: actionObservation(after),
  });
  const messages = Array.from({ length: 30 }, (_, index) => ({
    role: index === 0 ? 'system' : 'tool',
    content: [{ type: 'text', text: `历史动作 ${index}\n${observationText}` }],
  }));
  const serialized = timed(() => JSON.stringify(messages));
  timings['JSON.stringify 30 large observations'] = Number(
    serialized.ms.toFixed(1),
  );
  expectUnderSecond('JSON.stringify 30 large observations', serialized.ms);
  const estimated = timed(() => estimateTokens(serialized.value));
  timings['estimateTokens 30 large observations'] = Number(
    estimated.ms.toFixed(1),
  );
  expectUnderSecond('estimateTokens 30 large observations', estimated.ms);
  const redacted = timed(() => redactMessages(messages, []));
  timings['redactMessages 30 large observations'] = Number(
    redacted.ms.toFixed(1),
  );
  expectUnderSecond('redactMessages 30 large observations', redacted.ms);

  // Adversarially long patterns probe the quoted-value and URL regexp layers
  // without actual credentials or any external egress.
  const longNoisy =
    '"password":"' + 'x'.repeat(500_000) + '" ' + 'a'.repeat(500_000);
  const regexInput = [
    ['1MiB repeated/quoted-key text', longNoisy],
    [
      '1MiB long URL',
      `https://fixture.test/${'a'.repeat(900_000)}?token=${'x'.repeat(148_000)}`,
    ],
  ];
  for (const [label, text] of regexInput) {
    const result = timed(() =>
      redactMessages([{ role: 'user', content: [{ type: 'text', text }] }], []),
    );
    timings[`redaction ${label}`] = Number(result.ms.toFixed(1));
    expectUnderSecond(`redaction ${label}`, result.ms);
  }

  const { definition, finding } = caseAndFinding();
  let capturedPayload;
  const worker = new Worker({
    runtime: {
      model: async (_proof, _role, payload) => {
        capturedPayload = payload;
        return {
          requestResult: 'ok',
          data: {
            status: 'blocked',
            summary: '合成压测报告',
            verified: [],
            gaps: ['合成证据不足'],
            criteria: [],
            bug: null,
          },
        };
      },
    },
    browser: {},
    scratch: '.',
  });
  const reportSamples = [];
  for (let iteration = 0; iteration < 3; iteration++) {
    const result = timed(() =>
      worker.agentReport(
        {},
        'executor',
        { definition, finding },
        after,
        trail,
        new AbortController().signal,
      ),
    );
    await result.value;
    reportSamples.push(result.ms);
  }
  const reportMax = Math.max(...reportSamples);
  timings['agentReport compaction: 30 actions / 20 criteria / 1000 nodes'] =
    Number(reportMax.toFixed(1));
  expectUnderSecond('agentReport compaction', reportMax);
  assert.ok(capturedPayload, 'report path reached the fake model');

  t.diagnostic(`synthetic worst-of-3 timings (ms): ${JSON.stringify(timings)}`);
});
