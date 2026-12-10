import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseContract } from '@localqa/contracts';
import {
  denialGuidance,
  repeatedActionShortCircuitKey,
  Worker,
} from '../dist/index.js';

const PAGE_ID = '22222222-2222-4222-8222-222222222222';
const PAGE_ID_2 = '33333333-3333-4333-8333-333333333333';

function makeNode(nodeId, overrides = {}) {
  return {
    nodeId,
    frameId: 'main',
    role: 'button',
    name: '查询',
    text: '查询',
    visible: true,
    enabled: true,
    bounds: { left: 0, top: 0, width: 120, height: 36 },
    ...overrides,
  };
}

function makeSnapshot(stateVersion, nodes, overrides = {}) {
  return parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId: PAGE_ID,
    frameIds: [...new Set(['main', ...nodes.map((node) => node.frameId)])],
    displayUrl: 'http://fixture.local/orders',
    title: 'Orders',
    responseStatus: 200,
    capturedAt: '2026-12-10T10:00:00.000Z',
    stateVersion,
    viewport: { width: 1280, height: 720 },
    nodes,
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
    ...overrides,
  });
}

function targetOf(snap, node, { omitFrameId = false } = {}) {
  return {
    snapshotId: snap.snapshotId,
    pageId: snap.pageId,
    ...(omitFrameId ? {} : { frameId: node.frameId }),
    nodeId: node.nodeId,
  };
}

const payloadText = (payload) =>
  payload.messages
    .flatMap((message) => message.content.map((part) => part.text ?? ''))
    .join('\n');

const isReportSchema = (schema) =>
  Boolean(schema?.properties && 'status' in schema.properties);

function makeDefaultReport() {
  return {
    status: 'blocked',
    summary: '部分操作触发重复限制，基于已收集证据结束。',
    verified: ['订单列表已打开'],
    criteria: [
      {
        criterionId: 'orders_check',
        result: 'unknown',
        reason: '控件重复点击无状态变化',
      },
    ],
    gaps: ['目标按钮多次点击未产生变化'],
    bug: null,
  };
}

/**
 * Runs one explorer or executor job with fake runtime & browser.
 * Tracks runtime.grant calls, runtime.record calls (DB steps/action_intents),
 * session.executeTool calls, model payloads (decisions vs report), and finish results.
 */
async function runWorkerTask({
  stage = 'execute',
  first,
  decisions,
  executeTool,
  grant,
  report = makeDefaultReport(),
  maxActionsPerCase = 12,
  actionPolicy = 'non_submitting',
}) {
  const role = stage === 'explore' ? 'explorer' : 'executor';
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
    case: randomUUID(),
  };
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p36b-shortcircuit-'));
  const taskDir = join(scratch, ids.task);
  const records = [];
  const finishes = [];
  const decisionPayloads = [];
  const reportPayloads = [];
  const grants = [];
  const browserCalls = [];
  let latestSnapshotId = null;
  let round = 0;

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
        stage,
        task: { id: ids.task, role },
        targetUrl: first.displayUrl,
        contextId: ids.context,
        ...(stage === 'execute'
          ? {
              definition: parseContract('CaseDefinition', {
                id: ids.case,
                runId: ids.run,
                projectId: ids.project,
                version: 1,
                title: '订单列表交互验收',
                summary: '验证筛选与按钮交互',
                preconditions: [],
                outline: ['打开订单列表', '尝试操作筛选与按钮'],
                criteria: [
                  {
                    id: 'orders_check',
                    kind: 'semantic',
                    description: '订单列表按钮按预期响应',
                    sourceKind: 'inferred',
                    sourceRef: 'observation:1',
                  },
                ],
              }),
            }
          : {}),
        run: {
          projectId: ids.project,
          id: ids.run,
          executionMode: 'smoke',
          effectiveConfig: {
            authProfileVersion: null,
            actionPolicy,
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
      if (isReportSchema(payload.outputSchema)) {
        reportPayloads.push(payload);
        return { requestResult: 'ok', data: report };
      }
      decisionPayloads.push(payload);
      const planned = decisions({ first });
      const decision = planned[round] ?? { done: true, toolCalls: [] };
      round += 1;
      return { requestResult: 'ok', data: decision };
    },
    async grant(_proof, call, _source, note) {
      grants.push({ call, note });
      if (grant) return grant(call, { latestSnapshotId, seq: grants.length });
      const target = call.args?.target;
      if (target && target.snapshotId !== latestSnapshotId) {
        throw Object.assign(new Error('stale snapshot in grant'), {
          code: 'VERSION_CONFLICT',
        });
      }
      return { step: { id: randomUUID(), seq: grants.length } };
    },
    async record(_proof, grantObj, status, recorded, evidence, reasonCode) {
      if (status === 'succeeded' && recorded) {
        latestSnapshotId = recorded.snapshotId;
      }
      records.push({
        stepId: grantObj?.step?.id ?? null,
        status,
        reasonCode: reasonCode ?? null,
        snapshot: recorded,
        evidence: evidence ?? [],
      });
    },
    async upload(_proof, artifact) {
      return artifact;
    },
    async finish(_proof, result, results) {
      finishes.push({ result, results });
    },
    async stop() {
      throw new Error('unexpected run stop');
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
        getContext: () => ({
          browser: () => ({ isConnected: () => true }),
          pages: () => [{ isClosed: () => false }],
        }),
        getPageById() {
          return undefined;
        },
        executeTool(call) {
          browserCalls.push(call);
          if (call.name === 'capture') {
            mkdirSync(taskDir, { recursive: true });
            const file = join(taskDir, `shot-${randomUUID()}.png`);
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
                createdAt: '2026-12-10T10:00:00.000Z',
                taskId: ids.task,
                stepId: null,
                caseId: null,
                snapshotId: null,
              }),
            };
          }
          return executeTool(call, { first, browserCalls });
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
      heartbeatMs: 10_000,
    });
    assert.equal(await worker.once(), true);
    return {
      records,
      finishes,
      decisionPayloads,
      reportPayloads,
      grants,
      browserCalls,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test('P36b: denialGuidance and repeatedActionShortCircuitKey canonicalization contracts', () => {
  const guidance = denialGuidance('REPEATED_ACTION_LIMIT');
  assert.match(
    guidance,
    /^同一操作在当前页面状态下已重复被拒，不要再重试，平台不会再派发到浏览器；请换其他操作或结束当前用例（done=true）并说明未覆盖部分。/,
  );
  assert.match(guidance, /换其他操作或结束/);
  assert.match(guidance, /navigate/);

  const snap1 = makeSnapshot(1, [
    makeNode('main_node_0'),
    makeNode('main_node_1', { name: '重置', text: '重置' }),
  ]);
  const snap2 = makeSnapshot(2, [makeNode('main_node_0')]);

  // click: omitted frameId normalizes to 'main'
  const clickImplicitFrame = repeatedActionShortCircuitKey(
    {
      name: 'click',
      args: { target: targetOf(snap1, snap1.nodes[0], { omitFrameId: true }) },
    },
    snap1.snapshotId,
  );
  const clickExplicitFrame = repeatedActionShortCircuitKey(
    {
      name: 'click',
      args: { target: targetOf(snap1, snap1.nodes[0]) },
    },
    snap1.snapshotId,
  );
  assert.ok(clickImplicitFrame);
  assert.equal(clickImplicitFrame, clickExplicitFrame);

  // hover vs click on same target stay distinct
  const hoverKey = repeatedActionShortCircuitKey(
    {
      name: 'hover',
      args: { target: targetOf(snap1, snap1.nodes[0]) },
    },
    snap1.snapshotId,
  );
  assert.ok(hoverKey);
  assert.notEqual(hoverKey, clickExplicitFrame);

  // press distinguishes key; select_option distinguishes value; type_text distinguishes text
  const pressEnter = repeatedActionShortCircuitKey(
    {
      name: 'press',
      args: { target: targetOf(snap1, snap1.nodes[0]), key: 'Enter' },
    },
    snap1.snapshotId,
  );
  const pressEscape = repeatedActionShortCircuitKey(
    {
      name: 'press',
      args: { target: targetOf(snap1, snap1.nodes[0]), key: 'Escape' },
    },
    snap1.snapshotId,
  );
  assert.ok(pressEnter && pressEscape);
  assert.notEqual(pressEnter, pressEscape);

  const selectA = repeatedActionShortCircuitKey(
    {
      name: 'select_option',
      args: { target: targetOf(snap1, snap1.nodes[0]), value: '操作人' },
    },
    snap1.snapshotId,
  );
  const selectB = repeatedActionShortCircuitKey(
    {
      name: 'select_option',
      args: { target: targetOf(snap1, snap1.nodes[0]), value: '角色名称' },
    },
    snap1.snapshotId,
  );
  assert.ok(selectA && selectB);
  assert.notEqual(selectA, selectB);

  const typeFoo = repeatedActionShortCircuitKey(
    {
      name: 'type_text',
      args: { target: targetOf(snap1, snap1.nodes[0]), text: 'Secret_A' },
    },
    snap1.snapshotId,
  );
  const typeBar = repeatedActionShortCircuitKey(
    {
      name: 'type_text',
      args: { target: targetOf(snap1, snap1.nodes[0]), text: 'Secret_B' },
    },
    snap1.snapshotId,
  );
  assert.ok(typeFoo && typeBar);
  assert.notEqual(typeFoo, typeBar);
  assert.equal(
    typeFoo.includes('Secret_A'),
    false,
    'typed text must not be stored verbatim in short-circuit key',
  );

  // navigate normalizes host/default-port while preserving query and hash
  const nav1 = repeatedActionShortCircuitKey(
    { name: 'navigate', args: { url: 'http://FIXTURE.LOCAL:80/orders?p=1#a' } },
    snap1.snapshotId,
  );
  const nav2 = repeatedActionShortCircuitKey(
    { name: 'navigate', args: { url: 'http://fixture.local/orders?p=1#a' } },
    snap1.snapshotId,
  );
  const navDifferentHash = repeatedActionShortCircuitKey(
    { name: 'navigate', args: { url: 'http://fixture.local/orders?p=1#b' } },
    snap1.snapshotId,
  );
  assert.ok(nav1 && nav2);
  assert.equal(nav1, nav2);
  assert.notEqual(nav1, navDifferentHash);

  // non-target tools scroll / switch_page / wait_for
  const scrollDown = repeatedActionShortCircuitKey(
    {
      name: 'scroll',
      args: { pageId: PAGE_ID, direction: 'down', pixels: 400 },
    },
    snap1.snapshotId,
  );
  const scrollUp = repeatedActionShortCircuitKey(
    {
      name: 'scroll',
      args: { pageId: PAGE_ID, direction: 'up', pixels: 400 },
    },
    snap1.snapshotId,
  );
  assert.ok(scrollDown && scrollUp);
  assert.notEqual(scrollDown, scrollUp);

  const switchP1 = repeatedActionShortCircuitKey(
    { name: 'switch_page', args: { pageId: PAGE_ID } },
    snap1.snapshotId,
  );
  const switchP2 = repeatedActionShortCircuitKey(
    { name: 'switch_page', args: { pageId: PAGE_ID_2 } },
    snap1.snapshotId,
  );
  assert.ok(switchP1 && switchP2);
  assert.notEqual(switchP1, switchP2);

  // stale snapshot returns null (never intercepts VERSION_CONFLICT)
  assert.equal(
    repeatedActionShortCircuitKey(
      { name: 'click', args: { target: targetOf(snap1, snap1.nodes[0]) } },
      snap2.snapshotId,
    ),
    null,
  );
  assert.equal(
    repeatedActionShortCircuitKey(
      {
        name: 'wait_for',
        args: {
          pageId: PAGE_ID,
          condition: 'element_visible',
          target: targetOf(snap1, snap1.nodes[0]),
          timeoutMs: 2000,
        },
      },
      snap2.snapshotId,
    ),
    null,
  );

  // malformed calls return null (never intercepts VALIDATION_ERROR)
  assert.equal(
    repeatedActionShortCircuitKey(
      {
        name: 'click',
        args: { target: { snapshotId: snap1.snapshotId, pageId: PAGE_ID } },
      },
      snap1.snapshotId,
    ),
    null,
  );
  assert.equal(
    repeatedActionShortCircuitKey(
      { name: 'navigate', args: {} },
      snap1.snapshotId,
    ),
    null,
  );
  assert.equal(
    repeatedActionShortCircuitKey(
      { name: 'unknown', args: {} },
      snap1.snapshotId,
    ),
    null,
  );
});

test('Scenario 1: browser REPEATED_ACTION_LIMIT seeds cache; 2nd identical call short-circuits before grant/browser/actionsUsed', async () => {
  const btn = makeNode('main_node_0', { name: '未处置', text: '未处置' });
  const first = makeSnapshot(1, [btn]);
  const finalSnap = makeSnapshot(2, [btn]);
  let browserClickCalls = 0;

  const {
    browserCalls,
    grants,
    records,
    decisionPayloads,
    reportPayloads,
    finishes,
  } = await runWorkerTask({
    stage: 'execute',
    first,
    maxActionsPerCase: 10,
    decisions: ({ first: snap1 }) => [
      // Round 0: browser refuses with REPEATED_ACTION_LIMIT (seeds short-circuit set)
      {
        done: false,
        toolCalls: [
          {
            name: 'click',
            args: { target: targetOf(snap1, btn, { omitFrameId: true }) },
          },
        ],
      },
      // Round 1: identical call (with explicit frameId: 'main') -> worker short-circuits
      {
        done: false,
        toolCalls: [{ name: 'click', args: { target: targetOf(snap1, btn) } }],
      },
      // Round 2: model sees strong guidance and stops cleanly
      { done: true, toolCalls: [] },
    ],
    executeTool: (call) => {
      if (call.name === 'navigate') {
        return { status: 'succeeded', reasonCode: null, data: first };
      }
      if (call.name === 'observe') {
        return { status: 'succeeded', reasonCode: null, data: finalSnap };
      }
      if (call.name === 'click') {
        browserClickCalls += 1;
        return {
          status: 'failed',
          reasonCode: 'REPEATED_ACTION_LIMIT',
          data: first,
        };
      }
      assert.fail(`unexpected browser call: ${call.name}`);
    },
  });

  // Browser received only 1 click (never dispatched on round 1)
  assert.equal(browserClickCalls, 1);
  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'click', 'capture', 'observe'],
  );

  // Runtime grant and DB step records only recorded 1 click (never granted/recorded on round 1)
  assert.deepEqual(
    grants.map(({ call }) => call.name),
    ['navigate', 'click', 'capture', 'observe'],
  );
  assert.deepEqual(
    records.map((r) => [r.status, r.reasonCode]),
    [
      ['succeeded', null], // initial navigate
      ['failed', 'REPEATED_ACTION_LIMIT'], // round 0 browser refusal
      ['succeeded', null], // final capture
      ['succeeded', null], // final_observation
    ],
  );

  // Round 1 short-circuit feedback includes REPEATED_ACTION_LIMIT + new guidance + 2nd refusal count
  assert.equal(decisionPayloads.length, 3);
  const afterFirstDenial = payloadText(decisionPayloads[1]);
  assert.match(
    afterFirstDenial,
    /"executed":false,"reasonCode":"REPEATED_ACTION_LIMIT"/,
  );
  assert.match(afterFirstDenial, /换其他操作或结束/);
  assert.doesNotMatch(afterFirstDenial, /第 2 次被拒/);

  const afterShortCircuit = payloadText(decisionPayloads[2]);
  assert.match(
    afterShortCircuit,
    /"executed":false,"reasonCode":"REPEATED_ACTION_LIMIT"/,
  );
  assert.match(afterShortCircuit, /换其他操作或结束/);
  assert.match(afterShortCircuit, /第 2 次被拒/);

  // actionsUsed was NOT incremented by the short-circuited click:
  // initial navigate (1) + round 0 browser click (1) + final_observation (1) = 3
  assert.equal(reportPayloads.length, 1);
  const reportPrompt = JSON.parse(
    reportPayloads[0].messages[1].content[0].text,
  );
  assert.equal(reportPrompt.caseBudget.actionsUsed, 3);
  assert.equal(reportPrompt.caseBudget.limitReached, false);

  const { result } = finishes[0];
  assert.equal(result.modelActionDenials, 2);
  assert.deepEqual(result.modelActionDenialReasons, {
    REPEATED_ACTION_LIMIT: 2,
  });
  assert.equal(result.caseActionLimit, undefined);
});

test('Scenario 1b: navigate REPEATED_ACTION_LIMIT with refreshed snapshot seeds postDenialSnapshotId and short-circuits normalized URL', async () => {
  const btn = makeNode('main_node_0');
  const first = makeSnapshot(1, [btn]);
  const failedNavSnap = makeSnapshot(2, [btn]);
  const recoverySnap = makeSnapshot(3, [btn]);
  const finalSnap = makeSnapshot(4, [btn]);
  let navCalls = 0;
  let observeCalls = 0;

  const { browserCalls, grants, decisionPayloads, finishes } =
    await runWorkerTask({
      stage: 'execute',
      first,
      maxActionsPerCase: 10,
      decisions: () => [
        // Round 0: navigate returns REPEATED_ACTION_LIMIT with a new snapshot -> recovery observe produces recoverySnap
        {
          done: false,
          toolCalls: [
            { name: 'navigate', args: { url: 'http://fixture.local/orders' } },
          ],
        },
        // Round 1: equivalent URL (uppercase host + default port :80) on recoverySnap -> worker short-circuits
        {
          done: false,
          toolCalls: [
            {
              name: 'navigate',
              args: { url: 'http://FIXTURE.LOCAL:80/orders' },
            },
          ],
        },
        { done: true, toolCalls: [] },
      ],
      executeTool: (call) => {
        if (call.name === 'navigate') {
          navCalls += 1;
          if (navCalls === 1) {
            return { status: 'succeeded', reasonCode: null, data: first };
          }
          return {
            status: 'failed',
            reasonCode: 'REPEATED_ACTION_LIMIT',
            data: failedNavSnap,
          };
        }
        if (call.name === 'observe') {
          observeCalls += 1;
          return {
            status: 'succeeded',
            reasonCode: null,
            data: observeCalls === 1 ? recoverySnap : finalSnap,
          };
        }
        assert.fail(`unexpected browser call: ${call.name}`);
      },
    });

  // Initial navigate (1) + round 0 navigate refusal (1) + recovery observe (1) + final capture + final observe;
  // round 1 equivalent navigate was short-circuited!
  assert.equal(navCalls, 2);
  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'navigate', 'observe', 'capture', 'observe'],
  );
  assert.deepEqual(
    grants.map(({ call }) => call.name),
    ['navigate', 'navigate', 'observe', 'capture', 'observe'],
  );
  assert.equal(decisionPayloads.length, 3);
  assert.equal(finishes[0].result.modelActionDenials, 2);
  assert.deepEqual(finishes[0].result.modelActionDenialReasons, {
    REPEATED_ACTION_LIMIT: 2,
  });
});

test('Scenario 2: 3 consecutive REPEATED_ACTION_LIMIT (1 browser + 2 short-circuits) trip circuit breaker early without setting caseLimitReached', async () => {
  const btn = makeNode('main_node_0', { name: '未处置', text: '未处置' });
  const first = makeSnapshot(1, [btn]);
  const finalSnap = makeSnapshot(2, [btn]);
  let clickDispatches = 0;

  // Test tight budget (maxActionsPerCase = 4 -> modelActionAllowance = 3) to also
  // prove short-circuits do not exhaust allowance and falsely trigger caseLimitReached.
  for (const maxActionsPerCase of [12, 4]) {
    clickDispatches = 0;
    const {
      browserCalls,
      grants,
      records,
      decisionPayloads,
      reportPayloads,
      finishes,
    } = await runWorkerTask({
      stage: 'execute',
      first,
      maxActionsPerCase,
      decisions: ({ first: snap1 }) =>
        Array.from({ length: maxActionsPerCase }, () => ({
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap1, btn) } },
          ],
        })),
      executeTool: (call) => {
        if (call.name === 'navigate') {
          return { status: 'succeeded', reasonCode: null, data: first };
        }
        if (call.name === 'observe') {
          return { status: 'succeeded', reasonCode: null, data: finalSnap };
        }
        if (call.name === 'click') {
          clickDispatches += 1;
          return {
            status: 'failed',
            reasonCode: 'REPEATED_ACTION_LIMIT',
            data: first,
          };
        }
        assert.fail(`unexpected call: ${call.name}`);
      },
    });

    // Stopped immediately after 3 rounds (1 browser refusal + 2 worker short-circuits),
    // never burning the remaining model rounds.
    assert.equal(decisionPayloads.length, 3);
    assert.equal(clickDispatches, 1);
    assert.deepEqual(
      browserCalls.map((c) => c.name),
      ['navigate', 'click', 'capture', 'observe'],
    );
    assert.deepEqual(
      grants.map(({ call }) => call.name),
      ['navigate', 'click', 'capture', 'observe'],
    );
    assert.equal(records.length, 4);

    // Normal closing path ran (capture + final_observation + agentReport + finishTask)
    assert.equal(reportPayloads.length, 1);
    const reportPrompt = JSON.parse(
      reportPayloads[0].messages[1].content[0].text,
    );
    assert.equal(reportPrompt.caseBudget.actionsUsed, 3);
    assert.equal(
      reportPrompt.caseBudget.limitReached,
      false,
      `maxActionsPerCase=${maxActionsPerCase} must never set caseLimitReached`,
    );

    assert.equal(finishes.length, 1);
    const { result } = finishes[0];
    assert.equal(result.caseActionLimit, undefined);
    assert.equal(result.modelActionDenials, 3);
    assert.deepEqual(result.modelActionDenialReasons, {
      REPEATED_ACTION_LIMIT: 3,
    });
    assert.doesNotMatch(
      result.agentReport.gaps.join('\n'),
      /本用例动作上限已用完/,
    );
  }
});

test('Scenario 2b: explore task also trips REPEATED_ACTION_NO_PROGRESS_LIMIT at 3 without burning remaining rounds', async () => {
  const btn = makeNode('main_node_0', { name: '更新时间', text: '更新时间' });
  const first = makeSnapshot(1, [btn]);

  const { browserCalls, grants, decisionPayloads, finishes } =
    await runWorkerTask({
      stage: 'explore',
      first,
      maxActionsPerCase: 20,
      decisions: ({ first: snap1 }) =>
        Array.from({ length: 20 }, () => ({
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap1, btn) } },
          ],
        })),
      executeTool: (call) => {
        if (call.name === 'navigate') {
          return { status: 'succeeded', reasonCode: null, data: first };
        }
        if (call.name === 'click') {
          return {
            status: 'failed',
            reasonCode: 'REPEATED_ACTION_LIMIT',
            data: first,
          };
        }
        assert.fail(`unexpected call: ${call.name}`);
      },
    });

  assert.equal(decisionPayloads.length, 3);
  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'click'],
  );
  assert.deepEqual(
    grants.map(({ call }) => call.name),
    ['navigate', 'click'],
  );
  assert.equal(finishes.length, 1);
  assert.equal(finishes[0].result.stage, 'explore');
  assert.equal(finishes[0].result.modelActionDenials, 3);
  assert.deepEqual(finishes[0].result.modelActionDenialReasons, {
    REPEATED_ACTION_LIMIT: 3,
  });
});

test('Scenario 3: succeeding with another action advances snapshotId, resets consecutive counter, and allows acting on same control on new snapshot', async () => {
  const btnA = makeNode('main_node_0', { name: '未处置', text: '未处置' });
  const btnB = makeNode('main_node_1', { name: '下一页', text: '下一页' });
  const snap1 = makeSnapshot(1, [btnA, btnB]);
  const snap2 = makeSnapshot(2, [btnA, btnB]);
  const snap3 = makeSnapshot(3, [btnA, btnB]);
  const clickSnapshots = [];

  const { browserCalls, grants, decisionPayloads, finishes } =
    await runWorkerTask({
      stage: 'explore',
      first: snap1,
      maxActionsPerCase: 15,
      decisions: () => [
        // Round 0: click(A, snap1) -> browser REPEATED_ACTION_LIMIT (consecutive = 1)
        {
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap1, btnA) } },
          ],
        },
        // Round 1: click(A, snap1) -> worker short-circuit (consecutive = 2)
        {
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap1, btnA) } },
          ],
        },
        // Round 2: click(B, snap1) -> succeeds, advances to snap2 (resets consecutive = 0)
        {
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap1, btnB) } },
          ],
        },
        // Round 3: click(A, snap2) -> NOT short-circuited; if browser refuses again, consecutive = 1 (not 3!)
        {
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap2, btnA) } },
          ],
        },
        // Round 4: click(A, snap2) -> short-circuited (consecutive = 2, loop STILL continues!)
        {
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap2, btnA) } },
          ],
        },
        // Round 5: click(B, snap2) -> succeeds, advances to snap3 (proves loop did not stall prematurely at round 3 or 4)
        {
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap2, btnB) } },
          ],
        },
        { done: true, toolCalls: [] },
      ],
      executeTool: (call) => {
        if (call.name === 'navigate') {
          return { status: 'succeeded', reasonCode: null, data: snap1 };
        }
        if (call.name === 'click') {
          const { nodeId, snapshotId } = call.args.target;
          clickSnapshots.push({ nodeId, snapshotId });
          if (nodeId === btnA.nodeId) {
            return {
              status: 'failed',
              reasonCode: 'REPEATED_ACTION_LIMIT',
              data: snapshotId === snap1.snapshotId ? snap1 : snap2,
            };
          }
          if (nodeId === btnB.nodeId) {
            return {
              status: 'succeeded',
              reasonCode: null,
              data: snapshotId === snap1.snapshotId ? snap2 : snap3,
            };
          }
        }
        assert.fail(`unexpected call: ${call.name}`);
      },
    });

  // Only 4 browser clicks happened: A@snap1, B@snap1, A@snap2, B@snap2 (the two repeats were short-circuited)
  assert.deepEqual(clickSnapshots, [
    { nodeId: btnA.nodeId, snapshotId: snap1.snapshotId },
    { nodeId: btnB.nodeId, snapshotId: snap1.snapshotId },
    { nodeId: btnA.nodeId, snapshotId: snap2.snapshotId },
    { nodeId: btnB.nodeId, snapshotId: snap2.snapshotId },
  ]);
  assert.equal(browserCalls.length, 5); // navigate + 4 clicks
  assert.equal(grants.length, 5);
  assert.equal(decisionPayloads.length, 7); // ran all 6 action rounds + final done=true
  assert.equal(finishes[0].result.modelActionDenials, 4);
  assert.deepEqual(finishes[0].result.modelActionDenialReasons, {
    REPEATED_ACTION_LIMIT: 4,
  });
});

test('Scenario 4: on same snapshot, switching tool (hover -> click), switching target, or varying press/select/type args is never short-circuited', async () => {
  const btnA = makeNode('main_node_0', { name: '筛选', text: '筛选' });
  const btnB = makeNode('main_node_1', { name: '重置', text: '重置' });
  const snap1 = makeSnapshot(1, [btnA, btnB]);
  const snap2 = makeSnapshot(2, [btnA, btnB]);
  const dispatched = [];

  const { browserCalls, grants, finishes } = await runWorkerTask({
    stage: 'explore',
    first: snap1,
    maxActionsPerCase: 12,
    decisions: () => [
      // Round 0: hover(A, snap1) -> browser REPEATED_ACTION_LIMIT (seeds hover+A+snap1)
      {
        done: false,
        toolCalls: [{ name: 'hover', args: { target: targetOf(snap1, btnA) } }],
      },
      // Round 1: hover(A, snap1) -> short-circuited
      {
        done: false,
        toolCalls: [{ name: 'hover', args: { target: targetOf(snap1, btnA) } }],
      },
      // Round 2: hover(B, snap1) -> different target on same snapshot -> dispatched (succeeds on same snapshot or refuses)
      {
        done: false,
        toolCalls: [{ name: 'hover', args: { target: targetOf(snap1, btnB) } }],
      },
      // Round 3: click(A, snap1) -> different tool on same target & same snapshot -> dispatched and succeeds!
      {
        done: false,
        toolCalls: [{ name: 'click', args: { target: targetOf(snap1, btnA) } }],
      },
      { done: true, toolCalls: [] },
    ],
    executeTool: (call) => {
      if (call.name === 'navigate') {
        return { status: 'succeeded', reasonCode: null, data: snap1 };
      }
      dispatched.push({
        name: call.name,
        nodeId: call.args?.target?.nodeId ?? null,
      });
      if (call.name === 'hover' && call.args.target.nodeId === btnA.nodeId) {
        return {
          status: 'failed',
          reasonCode: 'REPEATED_ACTION_LIMIT',
          data: snap1,
        };
      }
      if (call.name === 'hover' && call.args.target.nodeId === btnB.nodeId) {
        // Keep snapshot unchanged (snap1) so Round 3 tests click(A, snap1) on the exact same snapshotId
        return { status: 'succeeded', reasonCode: null, data: snap1 };
      }
      if (call.name === 'click' && call.args.target.nodeId === btnA.nodeId) {
        return { status: 'succeeded', reasonCode: null, data: snap2 };
      }
      assert.fail(`unexpected call: ${call.name}`);
    },
  });

  assert.deepEqual(dispatched, [
    { name: 'hover', nodeId: btnA.nodeId },
    { name: 'hover', nodeId: btnB.nodeId },
    { name: 'click', nodeId: btnA.nodeId },
  ]);
  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'hover', 'hover', 'click'],
  );
  assert.equal(grants.length, 4);
  assert.equal(finishes[0].result.modelActionDenials, 2);
  assert.deepEqual(finishes[0].result.modelActionDenialReasons, {
    REPEATED_ACTION_LIMIT: 2,
  });
});

test('Scenario 5: stale snapshot target (target.snapshotId !== currentSnapshot.snapshotId) is NOT short-circuited and still follows VERSION_CONFLICT', async () => {
  const btnA = makeNode('main_node_0', { name: '未处置', text: '未处置' });
  const btnB = makeNode('main_node_1', { name: '刷新数据', text: '刷新数据' });
  const snap1 = makeSnapshot(1, [btnA, btnB]);
  const snap2 = makeSnapshot(2, [btnA, btnB]);
  const snap3 = makeSnapshot(3, [btnA, btnB]);

  const { browserCalls, grants, decisionPayloads, finishes } =
    await runWorkerTask({
      stage: 'explore',
      first: snap1,
      maxActionsPerCase: 10,
      decisions: () => [
        // Round 0: click(A, snap1) -> browser REPEATED_ACTION_LIMIT (seeds click+A+snap1)
        {
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap1, btnA) } },
          ],
        },
        // Round 1: click(B, snap1) -> succeeds and advances current snapshot to snap2
        {
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap1, btnB) } },
          ],
        },
        // Round 2: model mistakenly replays stale click(A, snap1) while currentSnapshot is snap2
        // Must NOT be short-circuited as REPEATED_ACTION_LIMIT; must reach grant and yield VERSION_CONFLICT + recovery observe
        {
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap1, btnA) } },
          ],
        },
        { done: true, toolCalls: [] },
      ],
      executeTool: (call) => {
        if (call.name === 'navigate') {
          return { status: 'succeeded', reasonCode: null, data: snap1 };
        }
        if (call.name === 'click' && call.args.target.nodeId === btnA.nodeId) {
          return {
            status: 'failed',
            reasonCode: 'REPEATED_ACTION_LIMIT',
            data: snap1,
          };
        }
        if (call.name === 'click' && call.args.target.nodeId === btnB.nodeId) {
          return { status: 'succeeded', reasonCode: null, data: snap2 };
        }
        if (call.name === 'observe') {
          return { status: 'succeeded', reasonCode: null, data: snap3 };
        }
        assert.fail(`unexpected call: ${call.name}`);
      },
    });

  // Round 2 stale click reached runtime.grant (which threw VERSION_CONFLICT), triggering recovery observe
  assert.deepEqual(
    grants.map(({ call }) => call.name),
    ['navigate', 'click', 'click', 'click', 'observe'],
  );
  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'click', 'click', 'observe'],
  );
  const afterStale = payloadText(decisionPayloads[3]);
  assert.match(afterStale, /"executed":false,"reasonCode":"VERSION_CONFLICT"/);
  assert.match(afterStale, new RegExp(snap3.snapshotId));

  assert.equal(finishes[0].result.modelActionDenials, 2);
  assert.deepEqual(finishes[0].result.modelActionDenialReasons, {
    REPEATED_ACTION_LIMIT: 1,
    VERSION_CONFLICT: 1,
  });
});

test('Scenario 6: malformed tool calls are never short-circuited and still return VALIDATION_ERROR from dispatcher', async () => {
  const btn = makeNode('main_node_0', { name: '查询', text: '查询' });
  const snap1 = makeSnapshot(1, [btn]);

  const { browserCalls, grants, decisionPayloads, finishes } =
    await runWorkerTask({
      stage: 'explore',
      first: snap1,
      maxActionsPerCase: 10,
      decisions: () => [
        // Round 0: seed REPEATED_ACTION_LIMIT on click(btn, snap1)
        {
          done: false,
          toolCalls: [
            { name: 'click', args: { target: targetOf(snap1, btn) } },
          ],
        },
        // Round 1: malformed click missing nodeId -> must reach dispatcher and get VALIDATION_ERROR
        {
          done: false,
          toolCalls: [
            {
              name: 'click',
              args: {
                target: { snapshotId: snap1.snapshotId, pageId: snap1.pageId },
              },
            },
          ],
        },
        // Round 2: malformed navigate missing url -> VALIDATION_ERROR
        {
          done: false,
          toolCalls: [{ name: 'navigate', args: {} }],
        },
        { done: true, toolCalls: [] },
      ],
      executeTool: (call) => {
        if (call.name === 'navigate') {
          return { status: 'succeeded', reasonCode: null, data: snap1 };
        }
        if (call.name === 'click') {
          return {
            status: 'failed',
            reasonCode: 'REPEATED_ACTION_LIMIT',
            data: snap1,
          };
        }
        assert.fail(`unexpected call: ${call.name}`);
      },
    });

  assert.deepEqual(
    browserCalls.map((c) => c.name),
    ['navigate', 'click'],
  );
  assert.deepEqual(
    grants.map(({ call }) => call.name),
    ['navigate', 'click'],
  );
  assert.match(
    payloadText(decisionPayloads[2]),
    /"executed":false,"reasonCode":"VALIDATION_ERROR"/,
  );
  assert.match(
    payloadText(decisionPayloads[3]),
    /"executed":false,"reasonCode":"VALIDATION_ERROR"/,
  );
  assert.equal(finishes[0].result.modelActionDenials, 3);
  assert.deepEqual(finishes[0].result.modelActionDenialReasons, {
    REPEATED_ACTION_LIMIT: 1,
    VALIDATION_ERROR: 2,
  });
});

test('Scenario 7: short-circuit state and consecutive counter are isolated per task/case on the same Worker instance', async () => {
  const btn = makeNode('main_node_0', { name: '未处置', text: '未处置' });
  // Intentionally reuse the exact same snapshotId across two separate tasks to prove
  // repeatedActionDeniedKeys is scoped inside executeBrowserWork() and never leaks.
  const sharedSnap = makeSnapshot(1, [btn]);
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p36b-isolation-'));
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    tasks: [randomUUID(), randomUUID()],
    contexts: [randomUUID(), randomUUID()],
  };
  let taskIdx = -1;
  const clicksByTask = [[], []];
  const finishes = [];
  let roundInTask = 0;

  const runtime = {
    async claim() {
      taskIdx += 1;
      roundInTask = 0;
      return {
        task: { id: ids.tasks[taskIdx], role: 'explorer' },
        fencingToken: 1,
        leaseToken: 'fake',
        contextVersion: 1,
      };
    },
    async work() {
      return {
        stage: 'explore',
        task: { id: ids.tasks[taskIdx], role: 'explorer' },
        targetUrl: sharedSnap.displayUrl,
        contextId: ids.contexts[taskIdx],
        run: {
          projectId: ids.project,
          id: ids.run,
          executionMode: 'smoke',
          effectiveConfig: {
            authProfileVersion: null,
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
    async model() {
      const clickDecision = {
        done: false,
        toolCalls: [
          { name: 'click', args: { target: targetOf(sharedSnap, btn) } },
        ],
      };
      // Task 0 sends 3 identical clicks (stalls at 3); Task 1 sends 1 click + done
      const plan =
        taskIdx === 0
          ? [clickDecision, clickDecision, clickDecision]
          : [clickDecision, { done: true, toolCalls: [] }];
      const decision = plan[roundInTask] ?? { done: true, toolCalls: [] };
      roundInTask += 1;
      return { requestResult: 'ok', data: decision };
    },
    async grant() {
      return { step: { id: randomUUID(), seq: 1 } };
    },
    async record() {},
    async finish(_proof, result) {
      finishes.push(result);
    },
    async stop() {
      throw new Error('unexpected run stop');
    },
    async heartbeat() {
      return { contextVersion: 1, cancelRequested: false };
    },
  };

  const browser = {
    async createSession() {
      const currentTaskIdx = taskIdx;
      return {
        id: ids.contexts[currentTaskIdx],
        activePageId: sharedSnap.pageId,
        getPageById() {
          return undefined;
        },
        executeTool(call) {
          if (call.name === 'navigate') {
            return { status: 'succeeded', reasonCode: null, data: sharedSnap };
          }
          if (call.name === 'click') {
            clicksByTask[currentTaskIdx].push(call);
            return currentTaskIdx === 0
              ? {
                  status: 'failed',
                  reasonCode: 'REPEATED_ACTION_LIMIT',
                  data: sharedSnap,
                }
              : { status: 'succeeded', reasonCode: null, data: sharedSnap };
          }
          assert.fail(`unexpected call: ${call.name}`);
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
      heartbeatMs: 10_000,
    });
    assert.equal(await worker.once(), true);
    assert.equal(await worker.once(), true);
    // Task 0 dispatched 1 click and short-circuited 2; Task 1 still dispatched its click cleanly
    assert.equal(clicksByTask[0].length, 1);
    assert.equal(clicksByTask[1].length, 1);
    assert.equal(finishes[0].modelActionDenials, 3);
    assert.equal(finishes[1].modelActionDenials, 0);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
