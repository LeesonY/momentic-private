// Pure Node: P39a worker feedback & observation diff unit tests.
// Covers:
// 1. press(Enter) no-effect hint captured right after session.executeTool() and
//    delivered via content[1] JSON (actionNotice + instruction), keeping
//    content[0] DISPATCHED strictly intact, 0 auto-clicks, and zero cross-step
//    leakage (including across VERSION_CONFLICT auto-rebind retries).
// 2. extractFieldValues skipping '排序：默认' on 22-column tables while keeping
//    active sort states and still triggering fieldValueChanged on 降序 -> 默认.
// 3. describeSortChanges 3-state transitions + null when unchanged so
//    trailEntry / actionObservation never gain extra keys on ordinary steps.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseContract } from '@localqa/contracts';
import {
  markPreDispatchVersionConflict,
  markPressNoEffectHint,
} from '@localqa/browser';
import {
  actionObservation,
  buildMilestoneObservation,
  describeSortChanges,
  extractFieldValues,
  REPORT_MILESTONE_ITEM_LIMIT,
  trailEntry,
  Worker,
} from '../dist/index.js';

const pageId = '22222222-2222-4222-8222-222222222222';
let seed = 0;

const node = (nodeId, extra = {}) =>
  parseContract('SnapshotNode', {
    nodeId,
    frameId: 'main',
    role: 'statictext',
    name: '',
    text: '',
    visible: true,
    enabled: true,
    bounds: { left: 0, top: 0, width: 120, height: 32 },
    ...extra,
  });

function snapshot(nodes, url = 'http://fixture.local/audit-log') {
  seed += 1;
  return parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId,
    frameIds: ['main'],
    displayUrl: url,
    title: '操作日志',
    responseStatus: 200,
    capturedAt: new Date(Date.UTC(2026, 11, 10, 0, 0, seed)).toISOString(),
    stateVersion: seed,
    viewport: { width: 1280, height: 720 },
    nodes: [
      node('main_root', { role: 'main', name: '操作日志', text: '操作日志' }),
      ...nodes,
    ],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  });
}

const definition = parseContract('CaseDefinition', {
  id: randomUUID(),
  runId: randomUUID(),
  projectId: randomUUID(),
  title: 'P39a 搜索与排序验证',
  summary: '验证 Enter 无效提示转点搜索图标及排序状态变化观测。',
  preconditions: [],
  outline: ['输入关键字后按 Enter', '点击关联搜索按钮', '切换更新时间排序'],
  criteria: [
    {
      id: 'search_and_sort',
      kind: 'semantic',
      description: '搜索与排序均可观察到明确状态变化',
      sourceRef: 'session:planner',
      sourceKind: 'inferred',
    },
  ],
  requiresLogin: false,
  version: 1,
});

const success = (data) => ({ status: 'succeeded', reasonCode: null, data });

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

async function runExecutor({ proposedRounds, executeTool }) {
  const ids = {
    project: randomUUID(),
    run: randomUUID(),
    task: randomUUID(),
    context: randomUUID(),
  };
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p39a-worker-'));
  const modelPayloads = [];
  const dispatchedCalls = [];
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
        targetUrl: 'http://fixture.local/audit-log',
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
      if (Array.isArray(schema.required) && schema.required.includes('bug')) {
        return {
          requestResult: 'ok',
          data: {
            status: 'passed',
            summary: '搜索与排序验证完成',
            verified: ['搜索图标可点击', '排序方向变化可见'],
            gaps: [],
            criteria: [
              {
                criterionId: 'search_and_sort',
                result: 'passed',
                reason: '已验证',
              },
            ],
            bug: null,
            reportVersion: 2,
            blockerType: null,
            blockedStep: null,
            blockerEvidence: null,
          },
        };
      }
      round += 1;
      const calls = proposedRounds[round - 1];
      if (calls?.length) {
        return { requestResult: 'ok', data: { done: false, toolCalls: calls } };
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
    async finish() {},
    async stop() {},
    async heartbeat() {
      return { contextVersion: 1, cancellationRequested: false };
    },
  };
  const browser = {
    async createSession() {
      return {
        id: ids.context,
        activePageId: pageId,
        getContext: () => ({
          browser: () => ({ isConnected: () => true }),
          pages: () => [{ isClosed: () => false }],
        }),
        getPageById() {
          return undefined;
        },
        async sameTargetLocation() {
          return true;
        },
        executeTool(call) {
          dispatchedCalls.push(call);
          if (call.name === 'capture') return captureResult(ids, scratch);
          return executeTool(call);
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
    return { modelPayloads, dispatchedCalls };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test('Worker delivers press(Enter) no-effect hint in content[1] JSON with searchButtonNodeId, keeps content[0] DISPATCHED intact, performs 0 auto-clicks, and clears hint on next step', async () => {
  const keywordInput = node('input_kw', {
    role: 'textbox',
    inputType: 'text',
    name: '操作日志关键字',
    value: 'admin',
    focused: true,
  });
  const searchBtn = node('icon_search_btn', {
    role: 'button',
    name: '搜索',
    text: '',
    relatedNodeId: 'input_kw',
  });
  const entry = snapshot([keywordInput, searchBtn]);
  const afterPress = snapshot([keywordInput, searchBtn]);
  const afterClick = snapshot([
    keywordInput,
    searchBtn,
    node('result_row', {
      role: 'listitem',
      name: 'admin | 192.168.111.10',
      text: 'admin | 192.168.111.10',
    }),
  ]);
  const finalObs = snapshot([
    keywordInput,
    searchBtn,
    node('result_row', {
      role: 'listitem',
      name: 'admin | 192.168.111.10',
      text: 'admin | 192.168.111.10',
    }),
  ]);

  const hintMessage =
    'Enter 没有触发请求或页面变化，可改点搜索按钮（nodeId=icon_search_btn，name=搜索）。';
  const result = await runExecutor({
    proposedRounds: [
      [
        {
          name: 'press',
          args: {
            key: 'Enter',
            target: {
              snapshotId: entry.snapshotId,
              pageId,
              frameId: 'main',
              nodeId: 'input_kw',
            },
          },
        },
      ],
      [
        {
          name: 'click',
          args: {
            target: {
              snapshotId: afterPress.snapshotId,
              pageId,
              frameId: 'main',
              nodeId: 'icon_search_btn',
            },
          },
        },
      ],
    ],
    executeTool(call) {
      if (call.name === 'navigate') return success(entry);
      if (call.name === 'press') {
        return markPressNoEffectHint(success(afterPress), {
          key: 'Enter',
          inputNodeId: 'input_kw',
          searchButtonNodeId: 'icon_search_btn',
          searchButtonName: '搜索',
          message: hintMessage,
        });
      }
      if (call.name === 'click') return success(afterClick);
      if (call.name === 'observe') return success(finalObs);
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });

  // Strict 0 auto-clicks: only navigate -> press -> (agent-proposed) click -> capture -> observe
  assert.deepEqual(
    result.dispatchedCalls.map((c) => c.name),
    ['navigate', 'press', 'click', 'capture', 'observe'],
  );

  // Round 2 receives the tool message from press(Enter)
  const round2ToolMsgs = result.modelPayloads[1].messages.filter(
    (m) => m.role === 'tool',
  );
  assert.equal(round2ToolMsgs.length, 1);
  assert.equal(
    round2ToolMsgs[0].content[0].text,
    'DISPATCHED {"executed":true,"action":"press"}',
  );
  const pressPayload = JSON.parse(round2ToolMsgs[0].content[1].text);
  assert.equal(pressPayload.actionNotice, hintMessage);
  assert.match(pressPayload.instruction, /click/);
  assert.match(pressPayload.instruction, /icon_search_btn/);
  assert.match(pressPayload.instruction, /不要重复按 Enter/);

  // Round 3 receives the tool message from click: hint must be cleared (no leakage!)
  const round3ToolMsgs = result.modelPayloads[2].messages.filter(
    (m) => m.role === 'tool',
  );
  assert.equal(round3ToolMsgs.length, 2);
  assert.equal(
    round3ToolMsgs[1].content[0].text,
    'DISPATCHED {"executed":true,"action":"click"}',
  );
  const clickPayload = JSON.parse(round3ToolMsgs[1].content[1].text);
  assert.equal('actionNotice' in clickPayload, false);
  assert.equal(
    clickPayload.instruction,
    '这是操作后的最新观察。下一轮只提出一条动作，目标必须来自此观察；某一步受阻时换下一条未尝试的步骤，全部步骤做完或剩下的都无法尝试时才 done=true。',
  );
});

test('Worker falls back to generic Enter hint when searchButtonNodeId is missing or disabled in after snapshot, and clears stale hint across VERSION_CONFLICT auto-rebind retry', async () => {
  const keywordInput = node('input_kw', {
    role: 'textbox',
    inputType: 'text',
    name: '关键字',
    value: 'ops',
    focused: true,
  });
  const disabledSearchBtn = node('icon_search_disabled', {
    role: 'button',
    name: '搜索',
    text: '',
    enabled: false,
    relatedNodeId: 'input_kw',
  });
  const entry = snapshot([keywordInput, disabledSearchBtn]);
  const refreshed = snapshot([keywordInput, disabledSearchBtn]);
  const afterRetryPress = snapshot([keywordInput, disabledSearchBtn]);
  const finalObs = snapshot([keywordInput, disabledSearchBtn]);

  let pressAttempts = 0;
  const result = await runExecutor({
    proposedRounds: [
      [
        {
          name: 'press',
          args: {
            key: 'Enter',
            target: {
              snapshotId: entry.snapshotId,
              pageId,
              frameId: 'main',
              nodeId: 'input_kw',
            },
          },
        },
      ],
    ],
    executeTool(call) {
      if (call.name === 'navigate') return success(entry);
      if (call.name === 'press') {
        pressAttempts += 1;
        if (pressAttempts === 1) {
          return markPreDispatchVersionConflict({
            status: 'failed',
            reasonCode: 'VERSION_CONFLICT',
            data: null,
          });
        }
        // Hint points to a disabled search button -> worker must NOT recommend clicking that disabled nodeId
        return markPressNoEffectHint(success(afterRetryPress), {
          key: 'Enter',
          inputNodeId: 'input_kw',
          searchButtonNodeId: 'icon_search_disabled',
          searchButtonName: '搜索',
          message:
            'Enter 没有触发请求或页面变化，可改点搜索按钮（nodeId=icon_search_disabled，name=搜索）。',
        });
      }
      if (call.name === 'observe') {
        return success(pressAttempts === 1 ? refreshed : finalObs);
      }
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });

  assert.equal(pressAttempts, 2);
  const toolMsg = result.modelPayloads[1].messages.find(
    (m) => m.role === 'tool',
  );
  assert.equal(
    toolMsg.content[0].text,
    'DISPATCHED {"executed":true,"action":"press","targetNotice":"目标已按当前页面重新定位"}',
  );
  const payload = JSON.parse(toolMsg.content[1].text);
  assert.equal(
    payload.actionNotice,
    'Enter 没有触发请求或页面变化，可改点页面上的搜索/查询按钮。',
  );
  assert.doesNotMatch(payload.instruction, /icon_search_disabled/);
  assert.match(payload.instruction, /搜索\/查询按钮/);
});

test('extractFieldValues skips "排序：默认" on 22-column tables while keeping active sort and form inputs, and 降序 -> 默认 triggers fieldValueChanged milestone', () => {
  const make22Columns = (updatedOrder) =>
    Array.from({ length: 22 }, (_, i) => {
      const colName = i === 20 ? '更新时间' : `列${i + 1}`;
      return node(`col_${i}`, {
        role: 'statictext',
        name: colName,
        text: colName,
        value: i === 20 ? updatedOrder : '排序：默认',
      });
    });

  const before = snapshot([
    node('kw_input', {
      role: 'textbox',
      name: '操作日志关键字',
      value: 'admin',
    }),
    ...make22Columns('排序：降序'),
  ]);
  const afterDefault = snapshot([
    node('kw_input', {
      role: 'textbox',
      name: '操作日志关键字',
      value: 'admin',
    }),
    ...make22Columns('排序：默认'),
  ]);
  const afterAsc = snapshot([
    node('kw_input', {
      role: 'textbox',
      name: '操作日志关键字',
      value: 'admin',
    }),
    ...make22Columns('排序：升序'),
  ]);

  const beforeVals = extractFieldValues(before);
  assert.deepEqual(beforeVals, ['操作日志关键字=admin', '更新时间=排序：降序']);
  assert.ok(beforeVals.length < REPORT_MILESTONE_ITEM_LIMIT);

  // A sortable <th data-testid="fc-table-updated-at-th"> and its inner statictext
  // must deduplicate to a single human-readable column label in both extractFieldValues and describeSortChanges.
  const withTestIdThBefore = snapshot([
    node('testid_fc-table-updated-at-th', {
      role: 'element',
      name: 'fc-table-updated-at-th',
      text: '更新时间',
      value: '排序：降序',
    }),
    ...make22Columns('排序：降序'),
  ]);
  const withTestIdThAfter = snapshot([
    node('testid_fc-table-updated-at-th', {
      role: 'element',
      name: 'fc-table-updated-at-th',
      text: '更新时间',
      value: '排序：默认',
    }),
    ...make22Columns('排序：默认'),
  ]);
  assert.deepEqual(extractFieldValues(withTestIdThBefore), [
    '更新时间=排序：降序',
  ]);
  assert.deepEqual(describeSortChanges(withTestIdThBefore, withTestIdThAfter), [
    '更新时间：排序：降序 → 排序：默认',
  ]);

  const defaultVals = extractFieldValues(afterDefault);
  assert.deepEqual(defaultVals, ['操作日志关键字=admin']);

  // Without any form input: ['更新时间=排序：降序'] -> [] still triggers milestone!
  const tableOnlyBefore = snapshot(make22Columns('排序：降序'));
  const tableOnlyDefault = snapshot(make22Columns('排序：默认'));
  assert.deepEqual(extractFieldValues(tableOnlyBefore), [
    '更新时间=排序：降序',
  ]);
  assert.deepEqual(extractFieldValues(tableOnlyDefault), []);

  const milestoneToDefault = buildMilestoneObservation(
    { seq: 2, action: 'click', target: 'statictext 更新时间', executed: true },
    tableOnlyBefore,
    tableOnlyDefault,
    null,
    null,
  );
  assert.ok(
    milestoneToDefault,
    '降序 -> 默认 must still trigger fieldValueChanged milestone',
  );
  assert.equal(milestoneToDefault.fieldValues, undefined);

  const milestoneToAsc = buildMilestoneObservation(
    { seq: 3, action: 'click', target: 'statictext 更新时间', executed: true },
    afterDefault,
    afterAsc,
    null,
    null,
  );
  assert.ok(milestoneToAsc);
  assert.deepEqual(milestoneToAsc.fieldValues, [
    '操作日志关键字=admin',
    '更新时间=排序：升序',
  ]);
});

test('describeSortChanges reports 3-state transitions, caps at 6, ignores unchanged/textboxes/new pages, and keeps trailEntry/actionObservation clean when null', async () => {
  const header = (id, label, value, role = 'statictext') =>
    node(id, {
      role,
      name: label,
      text: label,
      ...(value !== undefined ? { value } : {}),
    });

  const sDesc = snapshot([
    header('h_id', '序号', '排序：默认'),
    header('h_created', '创建时间', '排序：默认'),
    header('h_updated', '更新时间', '排序：降序'),
  ]);
  const sDefault = snapshot([
    header('h_id', '序号', '排序：默认'),
    header('h_created', '创建时间', '排序：默认'),
    header('h_updated', '更新时间', '排序：默认'),
  ]);
  const sAsc = snapshot([
    header('h_id', '序号', '排序：默认'),
    header('h_created', '创建时间', '排序：默认'),
    header('h_updated', '更新时间', '排序：升序'),
  ]);
  const sSwitchCol = snapshot([
    header('h_id', '序号', '排序：默认'),
    header('h_created', '创建时间', '排序：升序'),
    header('h_updated', '更新时间', '排序：默认'),
  ]);

  assert.deepEqual(describeSortChanges(sDesc, sDefault), [
    '更新时间：排序：降序 → 排序：默认',
  ]);
  assert.deepEqual(describeSortChanges(sDefault, sAsc), [
    '更新时间：排序：默认 → 排序：升序',
  ]);
  assert.deepEqual(describeSortChanges(sAsc, sDesc), [
    '更新时间：排序：升序 → 排序：降序',
  ]);
  assert.deepEqual(describeSortChanges(sDesc, sSwitchCol), [
    '创建时间：排序：默认 → 排序：升序',
    '更新时间：排序：降序 → 排序：默认',
  ]);

  // No change strictly returns null
  assert.equal(
    describeSortChanges(sDesc, snapshot(sDesc.nodes.slice(1))),
    null,
  );
  assert.equal(describeSortChanges(null, sDesc), null);
  assert.equal(describeSortChanges(sDesc, null), null);

  // Header transitioning from no sort value -> active sort value
  const sUnannotated = snapshot([header('h_updated', '更新时间', undefined)]);
  assert.deepEqual(describeSortChanges(sUnannotated, sAsc), [
    '更新时间：无 → 排序：升序',
  ]);
  // Newly navigated page whose column wasn't in before does not produce noise
  assert.equal(describeSortChanges(snapshot([]), sDesc), null);

  // Textbox value starting with "排序：" must not be mistaken for a table header
  const tbBefore = snapshot([
    node('tb_1', { role: 'textbox', name: '备注', value: '排序：默认' }),
  ]);
  const tbAfter = snapshot([
    node('tb_1', { role: 'textbox', name: '备注', value: '排序：升序' }),
  ]);
  assert.equal(describeSortChanges(tbBefore, tbAfter), null);

  // Cap at 6 items
  const manyBefore = snapshot(
    Array.from({ length: 8 }, (_, i) =>
      header(`c_${i}`, `列${i}`, '排序：默认'),
    ),
  );
  const manyAfter = snapshot(
    Array.from({ length: 8 }, (_, i) =>
      header(`c_${i}`, `列${i}`, '排序：升序'),
    ),
  );
  const capped = describeSortChanges(manyBefore, manyAfter);
  assert.equal(capped.length, 6);

  // trailEntry & actionObservation omit sortChanges key when null, include it when present
  const clickCall = {
    name: 'click',
    args: {
      target: {
        snapshotId: sDesc.snapshotId,
        pageId,
        frameId: 'main',
        nodeId: 'h_updated',
      },
    },
  };
  const quietTrail = trailEntry(
    clickCall,
    sDesc,
    true,
    null,
    null,
    null,
    null,
    null,
  );
  assert.equal('sortChanges' in quietTrail, false);
  const quietObs = actionObservation(sDesc, null, null, true, null, null);
  assert.equal('sortChanges' in quietObs, false);

  const sortDiff = describeSortChanges(sDesc, sDefault);
  const activeTrail = trailEntry(
    clickCall,
    sDesc,
    true,
    null,
    null,
    null,
    null,
    sortDiff,
  );
  assert.deepEqual(activeTrail.sortChanges, [
    '更新时间：排序：降序 → 排序：默认',
  ]);
  const activeObs = actionObservation(
    sDefault,
    null,
    null,
    true,
    null,
    sortDiff,
  );
  assert.deepEqual(activeObs.sortChanges, [
    '更新时间：排序：降序 → 排序：默认',
  ]);

  // End-to-end worker loop populates sortChanges in both tool observation and report actions[]
  const finalObs = snapshot(sDefault.nodes.slice(1));
  const execRes = await runExecutor({
    proposedRounds: [[clickCall]],
    executeTool(call) {
      if (call.name === 'navigate') return success(sDesc);
      if (call.name === 'click') return success(sDefault);
      if (call.name === 'observe') return success(finalObs);
      assert.fail(`unexpected tool: ${call.name}`);
    },
  });
  const toolMsg = execRes.modelPayloads[1].messages.find(
    (m) => m.role === 'tool',
  );
  assert.deepEqual(
    JSON.parse(toolMsg.content[1].text).observation.sortChanges,
    ['更新时间：排序：降序 → 排序：默认'],
  );
  const reportPayload = JSON.parse(
    execRes.modelPayloads.at(-1).messages.at(-1).content[0].text,
  );
  assert.deepEqual(reportPayload.actions[0].sortChanges, [
    '更新时间：排序：降序 → 排序：默认',
  ]);
});
