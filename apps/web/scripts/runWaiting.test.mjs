import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MODEL_OUTAGE_STARTUP_NOTICE,
  RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
  RUN_MODEL_OUTAGE_MAX_WAIT_MS,
  activeRunWaiting,
  clearAllRunStartupNotices,
  clearRunStartupNotice,
  describeRunWaitingDetail,
  dismissRunStartupNotice,
  formatRunWaitingListText,
  formatRunWaitingShortText,
  formatWaitClockTime,
  formatWaitDuration,
  recordRunStartupNotice,
  resolveActiveRunStartupNotice,
  resolveCreatedRunStartupNotice,
  runWaitingDurationKind,
} from '../src/components/sessions/runWaiting.ts';

const webDir = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(new URL('../package.json', import.meta.url));
const viteRequire = createRequire(require.resolve('vite'));
const { build } = viteRequire('esbuild');

const NOW = new Date('2026-12-07T08:41:30.000Z');
const COOLDOWN_ISO = new Date(NOW.getTime() + 4 * 60_000).toISOString();
const DEADLINE_ISO = new Date(NOW.getTime() + 56 * 60_000).toISOString();
const NEXT_DAY_ISO = new Date(NOW.getTime() + 26 * 3600_000).toISOString();

function makeRun(overrides = {}) {
  return {
    id: 'run-p15-001',
    projectId: 'proj-001',
    creatorId: 'user-001',
    targetUrl: 'https://app.example.test/checkout',
    title: '结账主流程回归',
    status: 'queued',
    phase: 'plan',
    completion: 'none',
    terminationReason: null,
    contextVersion: 1,
    effectiveConfig: {
      allowedOrigins: ['https://app.example.test'],
      actionPolicy: 'non_submitting',
      taskIntent: 'flow',
      environmentVersion: 1,
      authProfileVersion: null,
      budget: {
        maxPages: 12,
        maxActions: 80,
        maxActionsPerCase: 25,
        maxCases: 6,
        maxDepth: 3,
        maxActiveSeconds: 600,
        maxModelCalls: 60,
        maxReproductions: 2,
        concurrency: 2,
      },
    },
    budgetUsed: {
      activeSeconds: 0,
      actions: 0,
      modelCalls: 0,
      reproductions: 0,
      totalTokens: 0,
    },
    createdAt: '2026-12-07T08:37:30.000Z',
    updatedAt: '2026-12-07T08:41:30.000Z',
    version: 1,
    waiting: null,
    startupNotice: null,
    ...overrides,
  };
}

function makeWaiting(overrides = {}) {
  return {
    reason: 'model_outage',
    summary: '模型服务暂不可用，排队等待恢复',
    detail:
      '所选模型档案当前处于熔断保护冷却期，系统将在冷却到期后自动探测并恢复执行，累计最长等待 60 分钟。',
    since: '2026-12-07T08:37:30.000Z',
    waitedMs: 4 * 60_000,
    cooldownUntil: COOLDOWN_ISO,
    availableAt: COOLDOWN_ISO,
    maxWaitMs: RUN_MODEL_OUTAGE_MAX_WAIT_MS,
    deadlineAt: DEADLINE_ISO,
    ...overrides,
  };
}

test('formatWaitDuration and formatWaitClockTime cover 60-minute cap, cross-day timestamps, and invalid inputs', () => {
  assert.equal(formatWaitDuration(0), '不足 1 分钟');
  assert.equal(formatWaitDuration(-500), '不足 1 分钟');
  assert.equal(formatWaitDuration(Number.NaN), '不足 1 分钟');
  assert.equal(formatWaitDuration(45_000), '45 秒');
  assert.equal(formatWaitDuration(4 * 60_000), '4 分钟');
  assert.equal(
    formatWaitDuration(RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS),
    '60 分钟',
  );

  assert.equal(formatWaitDuration(RUN_MODEL_OUTAGE_MAX_WAIT_MS), '60 分钟');
  assert.equal(formatWaitDuration(75 * 60_000), '1 小时 15 分钟');
  assert.equal(formatWaitDuration(120 * 60_000), '2 小时');

  const expectedClock = new Date(COOLDOWN_ISO).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  assert.equal(formatWaitClockTime(COOLDOWN_ISO, NOW), expectedClock);

  const nextDay = new Date(NEXT_DAY_ISO);
  const nextDayClock = nextDay.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  assert.equal(
    formatWaitClockTime(NEXT_DAY_ISO, NOW),
    `${nextDay.getMonth() + 1}月${nextDay.getDate()}日 ${nextDayClock}`,
  );
  assert.equal(formatWaitClockTime(null, NOW), '');
  assert.equal(formatWaitClockTime('not-an-iso-timestamp', NOW), '');
});

test('model_outage formats list and detail views with cooldown expiry, waited duration, 60m cap, and deadline', () => {
  const expectedCooldown = formatWaitClockTime(COOLDOWN_ISO, NOW);
  const expectedDeadline = formatWaitClockTime(DEADLINE_ISO, NOW);
  const run = makeRun({
    status: 'running',
    waiting: makeWaiting(),
  });

  assert.equal(
    formatRunWaitingListText(run, NOW),
    `等待原因：模型服务暂不可用（冷却至 ${expectedCooldown} · 已等 4 分钟 / 上限 60 分钟）`,
  );
  assert.equal(
    formatRunWaitingShortText(run, NOW),
    `模型服务暂不可用（冷却至 ${expectedCooldown}）`,
  );

  const detail = describeRunWaitingDetail(run, NOW);
  assert.ok(detail);
  assert.equal(detail.reason, 'model_outage');
  assert.equal(detail.tone, 'warning');
  assert.equal(detail.headline, '当前等待原因：模型服务暂不可用，排队等待恢复');
  assert.equal(
    detail.timelineLine,
    `模型服务暂不可用（冷却至 ${expectedCooldown} · 已等 4 分钟 / 上限 60 分钟）`,
  );
  assert.deepEqual(detail.metrics, [
    { label: '熔断冷却到期', value: expectedCooldown },
    { label: '已等待 / 上限', value: '4 分钟 / 最长 60 分钟' },
    { label: '超时截止时间', value: expectedDeadline },
  ]);

  // Half-open probe without cooldownUntil falls back gracefully without fabricating a cooldown time
  const probeRun = makeRun({
    waiting: makeWaiting({
      cooldownUntil: null,
      availableAt: null,
      waitedMs: 0,
      since: null,
    }),
  });
  assert.equal(
    formatRunWaitingListText(probeRun, NOW),
    '等待原因：模型服务暂不可用（等待探测恢复 · 已等 不足 1 分钟 / 上限 60 分钟）',
  );
});

test('model_outage never shows an expired cooldown: it reads as waiting for the recovery probe', () => {
  const pastIso = new Date(NOW.getTime() - 90_000).toISOString();
  const nextIso = new Date(NOW.getTime() + 30_000).toISOString();
  const run = makeRun({
    status: 'running',
    waiting: makeWaiting({
      summary: '模型服务暂不可用，等待探测恢复',
      cooldownUntil: pastIso,
      availableAt: nextIso,
    }),
  });
  const pastClock = formatWaitClockTime(pastIso, NOW);
  const list = formatRunWaitingListText(run, NOW);
  const short = formatRunWaitingShortText(run, NOW);
  assert.equal(
    list,
    '等待原因：模型服务暂不可用（等待探测恢复 · 已等 4 分钟 / 上限 60 分钟）',
  );
  assert.equal(short, '模型服务暂不可用（等待探测恢复）');
  assert.ok(!list.includes(pastClock) && !short.includes(pastClock));
  const detail = describeRunWaitingDetail(run, NOW);
  assert.deepEqual(detail.metrics.slice(0, 2), [
    { label: '熔断状态', value: '等待探测恢复' },
    { label: '下次探测时间', value: formatWaitClockTime(nextIso, NOW) },
  ]);
  assert.ok(!detail.timelineLine.includes(pastClock));
  assert.match(detail.timelineLine, /等待探测恢复/);
});

test('auth_sign_in_busy describes a capped FIFO retry without lease or active-budget consumption', () => {
  const retryAtIso = new Date(NOW.getTime() + 15_000).toISOString();
  const retryClock = formatWaitClockTime(retryAtIso, NOW);
  const run = makeRun({
    status: 'running',
    waiting: makeWaiting({
      reason: 'auth_sign_in_busy',
      summary: '同一账号正被其他任务使用',
      detail:
        '同一账号正被其他任务使用（正在登录，或独占运行占用），本任务预计 15 秒后重试登录；登录空闲后按队列顺序继续（已累计等待 2 分钟，排队期间不占用执行租约或活跃预算）。',
      since: new Date(NOW.getTime() - 2 * 60_000).toISOString(),
      waitedMs: 2 * 60_000,
      cooldownUntil: null,
      availableAt: retryAtIso,
      maxWaitMs: RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
      deadlineAt: new Date(
        NOW.getTime() - 2 * 60_000 + RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
      ).toISOString(),
    }),
  });

  const short = formatRunWaitingShortText(run, NOW);
  const list = formatRunWaitingListText(run, NOW);
  const detail = describeRunWaitingDetail(run, NOW);

  assert.equal(runWaitingDurationKind('auth_sign_in_busy'), 'backoff');
  assert.equal(short, '同账号被占用（已累计等 2 分钟）');
  assert.equal(
    list,
    `等待原因：同一账号正被其他任务使用（预计 ${retryClock} 重试 · 已累计等待 2 分钟 / 最长 60 分钟 · 截止 ${formatWaitClockTime(new Date(NOW.getTime() - 2 * 60_000 + RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS).toISOString(), NOW)} · 登录空闲后按队列顺序继续）`,
  );
  assert.ok(detail);
  assert.equal(detail.reason, 'auth_sign_in_busy');
  assert.equal(detail.tone, 'warning');
  assert.equal(detail.shortLabel, '同账号被占用');
  assert.equal(detail.headline, '当前等待原因：同一账号正被其他任务使用');
  assert.equal(
    detail.timelineLine,
    `同一账号正被其他任务使用（预计 ${retryClock} 重试 · 已累计等 2 分钟 / 最长 60 分钟 · 截止 ${formatWaitClockTime(new Date(NOW.getTime() - 2 * 60_000 + RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS).toISOString(), NOW)} · 登录空闲后按队列顺序继续）`,
  );
  assert.deepEqual(detail.metrics, [
    { label: '已等待 / 上限', value: '2 分钟 / 最长 60 分钟' },
    { label: '预计下次重试', value: retryClock },
    {
      label: '等待截止时间',
      value: formatWaitClockTime(
        new Date(
          NOW.getTime() - 2 * 60_000 + RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
        ).toISOString(),
        NOW,
      ),
    },
    { label: '登录队列', value: '登录空闲后按队列顺序继续' },
  ]);
  for (const text of [
    short,
    list,
    detail.headline,
    detail.description,
    detail.timelineLine,
    ...detail.metrics.map((m) => m.label),
  ]) {
    assert.doesNotMatch(text, /重试退避|瞬态错误|上限 10 分钟/);
  }

  const freshRun = makeRun({
    status: 'running',
    waiting: makeWaiting({
      reason: 'auth_sign_in_busy',
      summary: '同一账号正被其他任务使用',
      detail: '',
      since: new Date(NOW.getTime() - 15_000).toISOString(),
      waitedMs: 15_000,
      cooldownUntil: null,
      availableAt: retryAtIso,
      maxWaitMs: RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
      deadlineAt: new Date(
        NOW.getTime() - 15_000 + RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
      ).toISOString(),
    }),
  });
  assert.equal(formatRunWaitingShortText(freshRun, NOW), '同账号被占用');
  assert.equal(
    formatRunWaitingListText(freshRun, NOW),
    `等待原因：同一账号正被其他任务使用（预计 ${retryClock} 重试 · 已累计等待 15 秒 / 最长 60 分钟 · 截止 ${formatWaitClockTime(new Date(NOW.getTime() - 15_000 + RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS).toISOString(), NOW)} · 登录空闲后按队列顺序继续）`,
  );

  const fallbackRun = makeRun({
    status: 'queued',
    waiting: makeWaiting({
      reason: 'auth_sign_in_busy',
      summary: '',
      detail: '',
      since: null,
      waitedMs: 0,
      cooldownUntil: null,
      availableAt: null,
      maxWaitMs: RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
      deadlineAt: null,
    }),
  });
  assert.equal(formatRunWaitingShortText(fallbackRun, NOW), '同账号被占用');
  assert.equal(
    formatRunWaitingListText(fallbackRun, NOW),
    '等待原因：同一账号正被其他任务使用（最长等待 60 分钟 · 登录空闲后按队列顺序继续）',
  );
  const fallbackDetail = describeRunWaitingDetail(fallbackRun, NOW);
  assert.ok(fallbackDetail);
  assert.equal(
    fallbackDetail.timelineLine,
    '同一账号正被其他任务使用（最长等待 60 分钟 · 登录空闲后按队列顺序继续）',
  );
  assert.equal(
    fallbackDetail.description,
    '同一账号正被其他任务使用（正在登录，或独占运行占用），本任务每 15 秒按队列顺序重试；最长等待 60 分钟；超时后按登录未成功处理，等待期间不占用任务租约或活跃预算。',
  );
  assert.deepEqual(fallbackDetail.metrics, [
    { label: '已等待 / 上限', value: '未知 / 最长 60 分钟' },
    { label: '登录队列', value: '登录空闲后按队列顺序继续' },
  ]);
  assert.equal(resolveCreatedRunStartupNotice(run), null);
  assert.equal(recordRunStartupNotice(run), null);
});

test('all remaining waiting reasons distinguish backoff vs queue duration semantics', () => {
  const retryAtIso = new Date(NOW.getTime() + 20_000).toISOString();
  const retryClock = formatWaitClockTime(retryAtIso, NOW);
  const writeHoldDeadlineIso = new Date(NOW.getTime() + 10_000).toISOString();
  const writeHoldDeadlineClock = formatWaitClockTime(writeHoldDeadlineIso, NOW);

  assert.equal(runWaitingDurationKind('model_outage'), 'outage');
  assert.equal(runWaitingDurationKind('auth_sign_in_busy'), 'backoff');
  assert.equal(runWaitingDurationKind('retry_backoff'), 'backoff');
  assert.equal(runWaitingDurationKind('exclusive_run'), 'queue');
  assert.equal(runWaitingDurationKind('concurrency_reservation'), 'queue');
  assert.equal(runWaitingDurationKind('browser_slots_full'), 'queue');
  assert.equal(runWaitingDurationKind('control_slots_full'), 'queue');

  const cases = [
    {
      reason: 'exclusive_run',
      summary: '等待独占登录账号释放',
      waitedMs: 2 * 60_000,
      expectedShort: '等待独占登录账号释放（已排队 2 分钟）',
      expectedList: '等待原因：等待独占登录账号释放（已排队 2 分钟）',
      expectedTimeline: '等待独占登录账号释放（已排队 2 分钟）',
      expectedDurationLabel: '已排队时长',
    },
    {
      reason: 'concurrency_reservation',
      summary: '等待并发配额释放',
      waitedMs: 5_000,
      maxWaitMs: 15_000,
      deadlineAt: writeHoldDeadlineIso,
      expectedShort: '等待并发配额释放',
      // write_hold counts from the hold (051 semantics), not from a queue.
      expectedList: `等待原因：等待并发配额释放（已等 5 秒 / 上限 15 秒 · 最多等至 ${writeHoldDeadlineClock}）`,
      expectedTimeline: '等待并发配额释放（已等 5 秒）',
      expectedDurationLabel: '已等待时长',
    },
    {
      // project_slots: uncapped, counts from when the task became claimable.
      reason: 'concurrency_reservation',
      summary: '等待并发配额释放',
      waitedMs: 2 * 60_000,
      expectedShort: '等待并发配额释放（已排队 2 分钟）',
      expectedList: '等待原因：等待并发配额释放（已排队 2 分钟）',
      expectedTimeline: '等待并发配额释放（已排队 2 分钟）',
      expectedDurationLabel: '已排队时长',
    },
    {
      reason: 'browser_slots_full',
      summary: '浏览器槽位已满，排队等待空闲槽位',
      waitedMs: 60_000,
      expectedShort: '浏览器槽位已满（已排队 1 分钟）',
      expectedList:
        '等待原因：浏览器槽位已满，排队等待空闲槽位（已排队 1 分钟）',
      expectedTimeline: '浏览器槽位已满，排队等待空闲槽位（已排队 1 分钟）',
      expectedDurationLabel: '已排队时长',
    },
    {
      reason: 'control_slots_full',
      summary: '控制槽位已满，排队等待规划槽位',
      waitedMs: 0,
      since: null,
      expectedShort: '控制槽位已满',
      expectedList: '等待原因：控制槽位已满，排队等待规划槽位',
      expectedTimeline: '控制槽位已满，排队等待规划槽位',
      expectedDurationLabel: '已排队时长',
    },
    {
      reason: 'retry_backoff',
      summary: '任务重试退避等待中',
      waitedMs: 12_000,
      availableAt: retryAtIso,
      expectedShort: '重试退避等待中',
      expectedList: `等待原因：任务重试退避等待中（预计 ${retryClock} 重试 · 本次退避已等 12 秒）`,
      expectedTimeline: `任务重试退避等待中（预计 ${retryClock} 重试 · 本次退避已等 12 秒）`,
      expectedDurationLabel: '本次退避时长',
    },
    {
      reason: 'retry_backoff',
      summary: '瞬态错误重试退避等待中',
      waitedMs: 2 * 60_000,
      availableAt: retryAtIso,
      expectedShort: '重试退避等待中（本次退避 2 分钟）',
      expectedList: `等待原因：瞬态错误重试退避等待中（预计 ${retryClock} 重试 · 本次退避已等 2 分钟）`,
      expectedTimeline: `瞬态错误重试退避等待中（预计 ${retryClock} 重试 · 本次退避已等 2 分钟）`,
      expectedDurationLabel: '本次退避时长',
    },
  ];

  for (const item of cases) {
    const run = makeRun({
      status: 'queued',
      waiting: makeWaiting({
        reason: item.reason,
        summary: item.summary,
        detail: '',
        waitedMs: item.waitedMs,
        since:
          item.since === undefined ? '2026-12-07T08:41:00.000Z' : item.since,
        cooldownUntil: null,
        availableAt: item.availableAt ?? null,
        maxWaitMs: item.maxWaitMs ?? null,
        deadlineAt: item.deadlineAt ?? null,
      }),
    });
    assert.equal(formatRunWaitingShortText(run, NOW), item.expectedShort);
    assert.equal(formatRunWaitingListText(run, NOW), item.expectedList);
    const detail = describeRunWaitingDetail(run, NOW);
    assert.ok(detail);
    assert.equal(detail.reason, item.reason);
    assert.equal(detail.timelineLine, item.expectedTimeline);
    assert.equal(detail.metrics[0]?.label, item.expectedDurationLabel);
    assert.ok(detail.description.length > 0);
  }
});

test('non-waiting or non-eligible statuses never expose stale waiting hints', () => {
  assert.equal(activeRunWaiting(null), null);
  assert.equal(formatRunWaitingListText(makeRun({ waiting: null }), NOW), null);
  assert.equal(describeRunWaitingDetail(makeRun({ waiting: null }), NOW), null);

  for (const status of [
    'completed',
    'failed',
    'cancelled',
    'cancelling',
    'awaiting_input',
    'draft',
  ]) {
    const settledOrPaused = makeRun({
      status,
      waiting: makeWaiting(),
    });
    assert.equal(activeRunWaiting(settledOrPaused), null);
    assert.equal(formatRunWaitingListText(settledOrPaused, NOW), null);
    assert.equal(formatRunWaitingShortText(settledOrPaused, NOW), null);
    assert.equal(describeRunWaitingDetail(settledOrPaused, NOW), null);
  }
});

test('startup model-outage notice triggers exact 60-minute Chinese copy and avoids false positives', () => {
  clearAllRunStartupNotices();
  assert.equal(
    MODEL_OUTAGE_STARTUP_NOTICE,
    '模型服务暂不可用，任务会排队等待，最长 60 分钟',
  );

  // Healthy creation or non-model waiting does NOT trigger startup outage notice
  const healthyRun = makeRun({
    id: 'run-healthy',
    waiting: null,
    startupNotice: null,
  });
  assert.equal(resolveCreatedRunStartupNotice(healthyRun), null);
  assert.equal(recordRunStartupNotice(healthyRun), null);
  assert.equal(resolveActiveRunStartupNotice('run-healthy', healthyRun), null);

  const slotWaitRun = makeRun({
    id: 'run-slots',
    startupNotice: null,
    waiting: makeWaiting({
      reason: 'browser_slots_full',
      summary: '浏览器槽位已满，排队等待空闲槽位',
      cooldownUntil: null,
    }),
  });
  assert.equal(resolveCreatedRunStartupNotice(slotWaitRun), null);
  assert.equal(recordRunStartupNotice(slotWaitRun), null);

  // Creation hitting model circuit breaker records exact notice
  const outageCreated = makeRun({
    id: 'run-outage-created',
    startupNotice: MODEL_OUTAGE_STARTUP_NOTICE,
    waiting: makeWaiting(),
  });
  assert.equal(
    recordRunStartupNotice(outageCreated),
    '模型服务暂不可用，任务会排队等待，最长 60 分钟',
  );
  // Visible on frame 1 before getRun resolves (`run === null`)
  assert.equal(
    resolveActiveRunStartupNotice('run-outage-created', null),
    '模型服务暂不可用，任务会排队等待，最长 60 分钟',
  );
  // Stays visible during `preflight` HTTP reachability window (`waiting: null`, `phase: 'preflight'`)
  const preflightWindow = makeRun({
    id: 'run-outage-created',
    status: 'running',
    phase: 'preflight',
    startupNotice: null,
    waiting: null,
  });
  assert.equal(
    resolveActiveRunStartupNotice('run-outage-created', preflightWindow),
    '模型服务暂不可用，任务会排队等待，最长 60 分钟',
  );
  // Stays visible when subsequent GET returns active `waiting` without `startupNotice`
  const polledOutage = makeRun({
    id: 'run-outage-created',
    phase: 'plan',
    startupNotice: null,
    waiting: makeWaiting(),
  });
  assert.equal(
    resolveActiveRunStartupNotice('run-outage-created', polledOutage),
    '模型服务暂不可用，任务会排队等待，最长 60 分钟',
  );
  // Auto-hides once GET in a non-preflight phase confirms `waiting === null` (model recovered)
  const recoveredRun = makeRun({
    id: 'run-outage-created',
    status: 'running',
    phase: 'plan',
    startupNotice: null,
    waiting: null,
  });
  assert.equal(
    resolveActiveRunStartupNotice('run-outage-created', recoveredRun),
    null,
  );
  clearRunStartupNotice('run-outage-created');

  // Creation response carrying waiting.reason === 'model_outage' also resolves exact notice, and manual dismiss clears it
  const inferredOutage = makeRun({
    id: 'run-outage-inferred',
    startupNotice: null,
    waiting: makeWaiting(),
  });
  assert.equal(
    recordRunStartupNotice(inferredOutage),
    '模型服务暂不可用，任务会排队等待，最长 60 分钟',
  );
  dismissRunStartupNotice('run-outage-inferred');
  assert.equal(
    resolveActiveRunStartupNotice('run-outage-inferred', inferredOutage),
    null,
  );
  clearAllRunStartupNotices();

  // All 5 run creation entry points wire recordRunStartupNotice
  const entryFiles = [
    '../src/pages/ProjectHomePage.tsx',
    '../src/pages/WorkbenchPage.tsx',
    '../src/components/saved-cases/RegressionRunModal.tsx',
    '../src/pages/SchedulesPage.tsx',
    '../src/components/findings/FindingRetestsSection.tsx',
  ];
  for (const relativePath of entryFiles) {
    const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
    assert.match(
      source,
      /recordRunStartupNotice\(/,
      `${relativePath} must record model-outage startup notice on run creation`,
    );
  }
});

test('SSR rendering covers SessionListRow, WorkbenchPage, SessionTimeline, and FindingRetestNotice', async () => {
  const scratchDir = await mkdtemp(
    join(tmpdir(), 'localqa-p15-run-waiting-ssr-'),
  );
  const bundlePath = join(scratchDir, 'ssr-harness.cjs');

  try {
    await build({
      stdin: {
        contents: `
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionListRow } from './src/pages/SessionsPage.tsx';
import { WorkbenchPage } from './src/pages/WorkbenchPage.tsx';
import { FindingRetestNotice } from './src/components/findings/FindingRetestsSection.tsx';
import {
  clearAllRunStartupNotices,
  recordRunStartupNotice,
} from './src/components/sessions/runWaiting.ts';
import { __setMockRunState, __setMockRouteParams } from 'mock-harness-state';

export function renderSessionRow(run, now) {
  return renderToStaticMarkup(
    React.createElement(SessionListRow, {
      run,
      now,
      onOpen: () => {},
    }),
  );
}

export function renderWorkbench({ runId, storeRun, recordedCreatedRun = null }) {
  clearAllRunStartupNotices();
  if (recordedCreatedRun) {
    recordRunStartupNotice(recordedCreatedRun);
  }
  __setMockRouteParams({ runId });
  __setMockRunState(storeRun);
  const html = renderToStaticMarkup(React.createElement(WorkbenchPage, null));
  clearAllRunStartupNotices();
  return html;
}

export function renderRetestBanner(run, recordedCreatedRun = run) {
  clearAllRunStartupNotices();
  if (recordedCreatedRun) {
    recordRunStartupNotice(recordedCreatedRun);
  }
  const html = renderToStaticMarkup(
    React.createElement(FindingRetestNotice, {
      retestNoticeRun: run,
      retestError: null,
      retests: [],
    }),
  );
  clearAllRunStartupNotices();
  return html;
}
`,
        resolveDir: webDir,
        loader: 'tsx',
      },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: bundlePath,
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'p15-offline-ssr-stubs',
          setup(builder) {
            builder.onResolve({ filter: /^mock-harness-state$/ }, () => ({
              path: 'mock-harness-state',
              namespace: 'p15-stubs',
            }));
            builder.onResolve({ filter: /api\/index\.ts$/ }, () => ({
              path: 'offline-api',
              namespace: 'p15-stubs',
            }));
            builder.onResolve({ filter: /state\/AppContext\.tsx$/ }, () => ({
              path: 'offline-app-ctx',
              namespace: 'p15-stubs',
            }));
            builder.onResolve({ filter: /state\/RunStore\.tsx$/ }, () => ({
              path: 'offline-run-store',
              namespace: 'p15-stubs',
            }));

            builder.onLoad({ filter: /.*/, namespace: 'p15-stubs' }, (args) => {
              if (args.path === 'mock-harness-state') {
                return {
                  loader: 'js',
                  contents: `
export let mockRouteParams = { runId: 'run-p15-001' };
export let mockRun = null;
export function __setMockRouteParams(next) { mockRouteParams = next; }
export function __setMockRunState(next) { mockRun = next; }
`,
                };
              }
              if (args.path === 'offline-api') {
                return {
                  loader: 'js',
                  contents: `
export const isUsingMock = () => false;
export const setUseMock = () => {};
export const fetchRunMessages = async () => [];
export const recordMessageRendered = () => {};
export class SseClient { connect() {} disconnect() {} retry() {} }
export const defaultApiClient = {
  listRuns: async () => ({ items: [], nextCursor: null }),
  listAuthProfiles: async () => ({ items: [], nextCursor: null }),
  listMembers: async () => ({ items: [], nextCursor: null }),
};
`,
                };
              }
              if (args.path === 'offline-app-ctx') {
                return {
                  loader: 'js',
                  contents: `
import { mockRouteParams } from 'mock-harness-state';
const ctx = () => ({
  currentUser: { id: 'user-001', email: 'qa@example.test', globalRole: 'admin' },
  projects: [{ id: 'proj-001', name: 'P15 项目', status: 'active' }],
  currentProject: { id: 'proj-001', name: 'P15 项目', status: 'active' },
  currentRoute: 'workbench',
  routeParams: mockRouteParams,
  isMock: false,
  sessionLoading: false,
  setRoute: () => {},
  setCurrentProject: () => {},
  replaceProject: () => {},
  removeProject: () => {},
  createProject: async () => ({ id: 'proj-001', name: 'P15 项目', status: 'active' }),
  refreshProjects: async () => [],
  toggleMock: () => {},
  getSessionGeneration: () => 1,
  expireSession: () => false,
  logout: async () => {},
  login: async () => {},
});
export const useApp = ctx;
export const useAppContext = ctx;
`,
                };
              }
              return {
                loader: 'js',
                resolveDir: webDir,
                contents: `
import { mockRun } from 'mock-harness-state';
export const RunStoreProvider = ({ children }) => children;
export const useRunStore = () => ({
  run: mockRun,
  cases: [],
  tasks: [],
  findings: [],
  report: null,
  session: null,
  activeInputRequest: null,
  messages: [],
  events: [],
  sseStatus: 'connected',
  reconnectAttempt: 0,
  loading: mockRun === null,
  error: null,
  reload: async () => {},
  cancelRun: async () => {},
  sendMessage: async () => {},
  respondInput: async () => {},
  retrySse: () => {},
});
`,
              };
            });
          },
        },
      ],
    });

    const harness = require(bundlePath);
    const expectedCooldown = formatWaitClockTime(COOLDOWN_ISO, NOW);

    // 1. SessionListRow renders waiting reason for active waiting run, omits for normal/completed
    const outageRun = makeRun({
      id: 'run-list-outage',
      status: 'queued',
      waiting: makeWaiting(),
    });
    const rowWaitingHtml = harness.renderSessionRow(outageRun, NOW);
    assert.match(
      rowWaitingHtml,
      /data-testid="session-waiting-run-list-outage"/,
    );
    assert.ok(
      rowWaitingHtml.includes(
        `等待原因：模型服务暂不可用（冷却至 ${expectedCooldown} · 已等 4 分钟 / 上限 60 分钟）`,
      ),
    );

    const rowNormalHtml = harness.renderSessionRow(
      makeRun({ id: 'run-list-normal', status: 'running', waiting: null }),
      NOW,
    );
    assert.doesNotMatch(rowNormalHtml, /session-waiting-/);

    const rowCompletedHtml = harness.renderSessionRow(
      makeRun({
        id: 'run-list-done',
        status: 'completed',
        waiting: makeWaiting(),
      }),
      NOW,
    );
    assert.doesNotMatch(rowCompletedHtml, /session-waiting-/);

    // 1b. SessionListRow + WorkbenchPage + SessionTimeline render capped FIFO auth_sign_in_busy waiting
    const signInRetryIso = new Date(NOW.getTime() + 15_000).toISOString();
    const signInRetryClock = formatWaitClockTime(signInRetryIso, NOW);
    const signInBusyRun = makeRun({
      id: 'run-list-signin-busy',
      status: 'running',
      phase: 'explore',
      waiting: makeWaiting({
        reason: 'auth_sign_in_busy',
        summary: '同一账号正被其他任务使用',
        detail:
          '同一账号正被其他任务使用（正在登录，或独占运行占用），本任务预计 15 秒后重试登录；登录空闲后按队列顺序继续（已累计等待 2 分钟，排队期间不占用执行租约或活跃预算）。',
        since: new Date(NOW.getTime() - 2 * 60_000).toISOString(),
        waitedMs: 2 * 60_000,
        cooldownUntil: null,
        availableAt: signInRetryIso,
        maxWaitMs: RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
        deadlineAt: new Date(
          NOW.getTime() - 2 * 60_000 + RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
        ).toISOString(),
      }),
    });
    const rowSignInBusyHtml = harness.renderSessionRow(signInBusyRun, NOW);
    assert.match(
      rowSignInBusyHtml,
      /data-testid="session-waiting-run-list-signin-busy"/,
    );
    assert.ok(rowSignInBusyHtml.includes('已累计等待 2 分钟 / 最长 60 分钟'));

    const liveSignInRetryIso = new Date(Date.now() + 15_000).toISOString();
    const signInBusyWorkbenchHtml = harness.renderWorkbench({
      runId: 'run-signin-busy-wb',
      storeRun: makeRun({
        id: 'run-signin-busy-wb',
        status: 'running',
        phase: 'explore',
        startupNotice: null,
        waiting: makeWaiting({
          reason: 'auth_sign_in_busy',
          summary: '同一账号正被其他任务使用',
          detail:
            '同一账号正被其他任务使用（正在登录，或独占运行占用），本任务预计 15 秒后重试登录；登录空闲后按队列顺序继续（已累计等待 2 分钟，排队期间不占用执行租约或活跃预算）。',
          since: new Date(Date.now() - 2 * 60_000).toISOString(),
          waitedMs: 2 * 60_000,
          cooldownUntil: null,
          availableAt: liveSignInRetryIso,
          maxWaitMs: RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
          deadlineAt: new Date(
            Date.now() - 2 * 60_000 + RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
          ).toISOString(),
        }),
      }),
    });
    assert.doesNotMatch(
      signInBusyWorkbenchHtml,
      /data-testid="run-startup-notice"/,
    );
    assert.match(
      signInBusyWorkbenchHtml,
      /data-testid="workbench-header-waiting"/,
    );
    assert.ok(
      signInBusyWorkbenchHtml.includes('同账号被占用（已累计等 2 分钟）'),
    );
    assert.match(signInBusyWorkbenchHtml, /data-testid="run-waiting-banner"/);
    assert.match(
      signInBusyWorkbenchHtml,
      /data-waiting-reason="auth_sign_in_busy"/,
    );
    assert.ok(signInBusyWorkbenchHtml.includes('同一账号正被其他任务使用'));
    assert.ok(signInBusyWorkbenchHtml.includes('已等待 / 上限'));
    assert.ok(signInBusyWorkbenchHtml.includes('2 分钟'));
    assert.ok(signInBusyWorkbenchHtml.includes('登录空闲后按队列顺序继续'));
    assert.doesNotMatch(
      signInBusyWorkbenchHtml,
      /重试退避|瞬态错误|AI 正在工作/,
    );

    // 2. WorkbenchPage frame 1 right after creation with model circuit breaker open (before getRun finishes)
    const createdWithOutage = makeRun({
      id: 'run-created-outage',
      status: 'queued',
      startupNotice: MODEL_OUTAGE_STARTUP_NOTICE,
      waiting: makeWaiting(),
    });
    const loadingWorkbenchHtml = harness.renderWorkbench({
      runId: 'run-created-outage',
      storeRun: null,
      recordedCreatedRun: createdWithOutage,
    });
    assert.match(loadingWorkbenchHtml, /data-testid="run-startup-notice"/);
    assert.ok(
      loadingWorkbenchHtml.includes(
        '模型服务暂不可用，任务会排队等待，最长 60 分钟',
      ),
    );

    // 2b. WorkbenchPage preserves startup notice during `preflight` window (`status: 'running', phase: 'preflight', waiting: null`)
    const preflightWorkbenchHtml = harness.renderWorkbench({
      runId: 'run-created-outage',
      storeRun: makeRun({
        id: 'run-created-outage',
        status: 'running',
        phase: 'preflight',
        startupNotice: null,
        waiting: null,
      }),
      recordedCreatedRun: createdWithOutage,
    });
    assert.match(preflightWorkbenchHtml, /data-testid="run-startup-notice"/);
    assert.ok(
      preflightWorkbenchHtml.includes(
        '模型服务暂不可用，任务会排队等待，最长 60 分钟',
      ),
    );
    assert.doesNotMatch(
      preflightWorkbenchHtml,
      /data-testid="run-waiting-banner"/,
    );

    // 3. WorkbenchPage + SessionTimeline once active waiting run snapshot loads
    // (the page renders against the real clock, so the cooldown must still run)
    const liveCooldownIso = new Date(Date.now() + 4 * 60_000).toISOString();
    const activeWorkbenchHtml = harness.renderWorkbench({
      runId: 'run-created-outage',
      storeRun: makeRun({
        id: 'run-created-outage',
        status: 'running',
        phase: 'plan',
        startupNotice: null,
        waiting: makeWaiting({
          cooldownUntil: liveCooldownIso,
          availableAt: liveCooldownIso,
        }),
      }),
      recordedCreatedRun: createdWithOutage,
    });
    assert.match(activeWorkbenchHtml, /data-testid="run-startup-notice"/);
    assert.ok(
      activeWorkbenchHtml.includes(
        '模型服务暂不可用，任务会排队等待，最长 60 分钟',
      ),
    );
    assert.match(activeWorkbenchHtml, /data-testid="workbench-header-waiting"/);
    assert.match(activeWorkbenchHtml, /data-testid="run-waiting-banner"/);
    assert.match(activeWorkbenchHtml, /data-waiting-reason="model_outage"/);
    assert.ok(activeWorkbenchHtml.includes('熔断冷却到期'));
    assert.ok(activeWorkbenchHtml.includes('4 分钟 / 最长 60 分钟'));
    assert.doesNotMatch(activeWorkbenchHtml, /AI 正在工作/);

    // 4. WorkbenchPage auto-collapses both banners once run advances past preflight (`phase: 'plan'`) with `waiting: null`
    const recoveredWorkbenchHtml = harness.renderWorkbench({
      runId: 'run-created-outage',
      storeRun: makeRun({
        id: 'run-created-outage',
        status: 'running',
        phase: 'plan',
        startupNotice: null,
        waiting: null,
      }),
      recordedCreatedRun: createdWithOutage,
    });
    assert.doesNotMatch(
      recoveredWorkbenchHtml,
      /data-testid="run-startup-notice"/,
    );
    assert.doesNotMatch(
      recoveredWorkbenchHtml,
      /data-testid="run-waiting-banner"/,
    );
    assert.doesNotMatch(
      recoveredWorkbenchHtml,
      /data-testid="workbench-header-waiting"/,
    );
    assert.ok(recoveredWorkbenchHtml.includes('AI 正在工作'));

    // 5. FindingRetestNotice renders exact 60-minute notice on creation AND preserves it during `preflight`, then collapses once `phase: 'plan'` + `waiting: null`
    const retestOutageHtml = harness.renderRetestBanner(createdWithOutage);
    assert.match(
      retestOutageHtml,
      /data-testid="finding-retest-startup-notice"/,
    );
    assert.ok(
      retestOutageHtml.includes(
        '模型服务暂不可用，任务会排队等待，最长 60 分钟',
      ),
    );

    const retestPreflightHtml = harness.renderRetestBanner(
      makeRun({
        id: 'run-created-outage',
        status: 'running',
        phase: 'preflight',
        startupNotice: null,
        waiting: null,
      }),
      createdWithOutage,
    );
    assert.match(
      retestPreflightHtml,
      /data-testid="finding-retest-startup-notice"/,
    );
    assert.ok(
      retestPreflightHtml.includes(
        '模型服务暂不可用，任务会排队等待，最长 60 分钟',
      ),
    );

    const retestRecoveredPlanHtml = harness.renderRetestBanner(
      makeRun({
        id: 'run-created-outage',
        status: 'running',
        phase: 'plan',
        startupNotice: null,
        waiting: null,
      }),
      createdWithOutage,
    );
    assert.doesNotMatch(
      retestRecoveredPlanHtml,
      /data-testid="finding-retest-startup-notice"/,
    );
    assert.ok(
      retestOutageHtml.includes(
        '模型服务暂不可用，任务会排队等待，最长 60 分钟',
      ),
    );

    const retestHealthyHtml = harness.renderRetestBanner(
      makeRun({ id: 'run-retest-ok', status: 'queued', waiting: null }),
    );
    assert.doesNotMatch(
      retestHealthyHtml,
      /data-testid="finding-retest-startup-notice"/,
    );
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
});
