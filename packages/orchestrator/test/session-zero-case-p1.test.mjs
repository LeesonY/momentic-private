import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import { reviewSessionProposal } from '../dist/session-planning.js';
import { sessionModelContext } from '../dist/session-schemas.js';
import {
  isTokenLikePathSegment,
  PLANNER_HREF_LIMIT,
  plannerSameOriginHref,
  summarizeExplorerObjective,
} from '../dist/session-agent.js';
import {
  endedOnPermissionQuestion,
  NON_SUBMITTING_PERMISSION_GAP,
  sessionTerminalReason,
  WRITE_SCOPE_FROZEN_GAP,
} from '../dist/run-outcome.js';
import { Worker } from '../../../apps/worker/dist/index.js';
import { candidate, proposal, sessionFixture } from './fixtures/session.mjs';

function makeSnapshot(displayUrl, nodes) {
  return parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId: randomUUID(),
    frameIds: ['main'],
    displayUrl,
    title: '导航工作台',
    responseStatus: 200,
    capturedAt: new Date().toISOString(),
    stateVersion: 1,
    viewport: { width: 1280, height: 720 },
    nodes,
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  });
}

function linkNode(id, text, overrides = {}) {
  return {
    nodeId: id,
    frameId: 'main',
    role: 'link',
    name: text,
    text,
    visible: true,
    enabled: true,
    bounds: { left: 10, top: 10, width: 100, height: 28 },
    ...overrides,
  };
}

test('P1.1a: planner observations project path-scoped same-origin link href and reviewSessionProposal accepts them for exploreTargets and entryUrl', async () => {
  const f = sessionFixture();
  const rootUrl = 'https://fixture.test/';
  const explorer = f.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'succeeded',
    result: { entryUrl: rootUrl },
  });
  const snap = makeSnapshot(rootUrl, [
    linkNode('nav_1', '表单输入与校验', {
      href: 'https://fixture.test/fix-03-form.html?token=%5Bredacted%5D',
    }),
    linkNode('nav_2', '系统配置', {
      href: 'https://fixture.test/system/config?tab=users',
    }),
    linkNode('nav_3', '外部帮助', {
      href: 'https://foreign.example/help',
    }),
    linkNode('nav_4', '敏感链接', {
      href: 'https://fixture.test/secret-route',
      sensitive: true,
    }),
  ]);

  const baseQuery = f.client.query.bind(f.client);
  f.client.query = async (sql, params = []) => {
    if (sql.includes('FROM page_snapshots') && sql.includes('task_id=ANY')) {
      return {
        rows: [
          {
            task_id: explorer.id,
            display_url: snap.displayUrl,
            redacted: true,
            sign_in: false,
          },
        ],
      };
    }
    if (sql.includes('SELECT document,auth_session_id FROM page_snapshots')) {
      return { rows: [{ document: snap, auth_session_id: null }] };
    }
    return baseQuery(sql, params);
  };

  const ctx = await f.agent.context(f.client, f.run);
  const projected = sessionModelContext(ctx);
  assert.equal(projected.observations.length, 1);
  const nodes = projected.observations[0].nodes;
  const formLink = nodes.find((n) => n.name === '表单输入与校验');
  const sysLink = nodes.find((n) => n.name === '系统配置');
  const extLink = nodes.find((n) => n.name === '外部帮助');
  const sensLink = nodes.find((n) => n.name === '敏感链接');

  assert.equal(formLink?.href, 'https://fixture.test/fix-03-form.html');
  assert.equal(sysLink?.href, 'https://fixture.test/system/config');
  assert.equal(extLink?.href, undefined);
  assert.equal(sensLink?.href, undefined);
  assert.doesNotMatch(JSON.stringify(projected), /token=|tab=users/u);

  // Planner can immediately dispatch both exploreTargets and cases using projected hrefs
  const reviewed = reviewSessionProposal(
    proposal({
      exploreTargets: [formLink.href],
      signedOutExploreTargets: ['https://fixture.test/login'],
      cases: [candidate('检查系统配置列表', sysLink.href, '查看节点管理列表')],
    }),
    {
      ...ctx,
      allowedOrigins: ['https://fixture.test'],
      protectedOrigins: [],
      existingCases: [],
      exploredUrls: ctx.session.exploredUrls,
    },
  );
  assert.deepEqual(reviewed.exploreTargets, [
    'https://fixture.test/fix-03-form.html',
  ]);
  assert.deepEqual(reviewed.signedOutExploreTargets, [
    'https://fixture.test/login',
  ]);
  assert.equal(reviewed.cases.length, 1);
  assert.equal(
    reviewed.cases[0].entryUrl,
    'https://fixture.test/system/config',
  );
});

test('P1.1b: Coordinator.work and Worker pass scrubbed, bounded sessionObjective to Explorer', async () => {
  const scrubbed = summarizeExplorerObjective(
    '测试 114-组3 系统配置/账号管理/操作日志；密码: secret123',
    [
      '重点展开左侧「系统配置」菜单',
      '重点展开左侧「系统配置」菜单',
      `补充说明 ${'甲'.repeat(600)}`,
    ],
  );
  assert.ok(scrubbed);
  assert.doesNotMatch(scrubbed, /secret123/u);
  assert.match(scrubbed, /系统配置.*重点展开左侧「系统配置」菜单/u);
  assert.ok(Array.from(scrubbed).length <= 500);

  // Verify Coordinator.work attaches sessionObjective for explorer jobs only
  const f = sessionFixture({ phase: 'explore' });
  f.state.session.objective = '重点测试系统配置下的账号管理与操作日志';
  const explorerJob = f.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'running',
    result: { entryUrl: f.run.targetUrl },
  });
  const baseQuery = f.client.query.bind(f.client);
  f.client.query = async (sql, params = []) => {
    if (sql.includes('SELECT redacted_text FROM run_messages')) {
      return {
        rows: [{ redacted_text: '不要在资产管理消耗步数' }],
      };
    }
    if (sql.includes('SELECT v.*,s.purpose FROM runs r')) {
      return { rows: [] };
    }
    return baseQuery(sql, params);
  };
  f.coordinator.validateLease = async () => ({ job: explorerJob, run: f.run });
  const explorerWork = await f.coordinator.work(
    { projectId: f.run.projectId, workerId: 'w-p1' },
    {
      taskId: explorerJob.id,
      leaseToken: 'tok',
      fencingToken: 1,
      contextVersion: 1,
    },
  );
  assert.equal(
    explorerWork.sessionObjective,
    '重点测试系统配置下的账号管理与操作日志；不要在资产管理消耗步数',
  );

  // Verify Worker forwards sessionObjective and directed instruction into Explorer model call
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-p1-explorer-'));
  try {
    const initialSnap = makeSnapshot(f.run.targetUrl, [
      linkNode('menu_sys', '系统配置', { href: 'https://fixture.test/system' }),
    ]);
    const browser = {
      async createSession() {
        return {
          id: explorerWork.contextId,
          activePageId: initialSnap.pageId,
          getPageById() {
            return undefined;
          },
          async executeTool() {
            return {
              status: 'succeeded',
              data: initialSnap,
            };
          },
          async getSnapshot() {
            return initialSnap;
          },
          getRecorder() {
            return {
              getFullConsoleLogs: () => [],
              getFullNetworkLogs: () => [],
              getRrwebEvents: () => [],
            };
          },
          async close() {},
        };
      },
    };

    const modelPayloads = [];
    const runtime = {
      async claim() {
        return {
          task: explorerJob.document,
          fencingToken: 1,
          leaseToken: 'tok',
          contextVersion: 1,
        };
      },
      async work() {
        return {
          ...explorerWork,
          signIn: false,
          withoutSignIn: false,
          authStateId: null,
          run: {
            ...explorerWork.run,
            effectiveConfig: {
              ...explorerWork.run.effectiveConfig,
              authProfileVersion: null,
            },
          },
        };
      },
      async heartbeat() {
        return { contextVersion: 1, cancelRequested: false };
      },
      async requireAnonymousOrInput() {
        return true;
      },
      async grant() {
        return { step: { id: randomUUID(), seq: 1 } };
      },
      async record() {},
      async model(_proof, role, payload) {
        modelPayloads.push({ role, payload });
        return {
          requestResult: 'ok',
          data: { done: true, note: '已完成定向观察', toolCalls: [] },
        };
      },
      async finish() {},
      async stop() {},
    };
    const worker = new Worker({
      runtime,
      browser,
      scratch,
      heartbeatMs: 10000,
    });
    assert.equal(await worker.once(), true);
    assert.equal(modelPayloads.length, 1);
    assert.equal(modelPayloads[0].role, 'explorer');
    const userJson = JSON.parse(
      modelPayloads[0].payload.messages.find((m) => m.role === 'user')
        .content[0].text,
    );
    assert.equal(
      userJson.sessionObjective,
      '重点测试系统配置下的账号管理与操作日志；不要在资产管理消耗步数',
    );
    assert.match(userJson.instruction, /优先围绕 sessionObjective.*定向探索/u);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('P1.2: EMPTY_DISPATCH from duplicate exploredUrls explicitly warns against re-exploring and instructs root-entry navigation cases', async () => {
  const f = sessionFixture({ phase: 'plan' });
  const rootUrl = 'https://fixture.test/';
  f.state.session.round = 2;
  f.state.session.exploredUrls = [rootUrl];
  const explorer = f.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'succeeded',
    result: { entryUrl: rootUrl },
  });
  const snap = makeSnapshot(rootUrl, [linkNode('nav_sys', '系统配置')]);
  const baseQuery = f.client.query.bind(f.client);
  f.client.query = async (sql, params = []) => {
    if (sql.includes('FROM page_snapshots') && sql.includes('task_id=ANY')) {
      return {
        rows: [
          {
            task_id: explorer.id,
            display_url: rootUrl,
            redacted: true,
            sign_in: false,
          },
        ],
      };
    }
    if (sql.includes('SELECT document,auth_session_id FROM page_snapshots')) {
      return { rows: [{ document: snap, auth_session_id: null }] };
    }
    return baseQuery(sql, params);
  };
  f.manager.result = { stage: 'plan', sessionRound: 2 };

  await f.agent.applyPlan(
    f.client,
    f.run,
    f.manager,
    proposal({
      rationale: '本轮从首页定向探索：优先展开系统配置菜单',
      exploreTargets: [rootUrl],
    }),
  );
  assert.equal(f.state.session.lastPlanFailure?.reasonCode, 'EMPTY_DISPATCH');
  assert.equal(f.state.session.invalidPlanStreak, 1);

  const nextCtx = await f.agent.context(f.client, f.run);
  const rejected = sessionModelContext(nextCtx).previousPlanRejected;
  assert.equal(rejected.reasonCode, 'EMPTY_DISPATCH');
  assert.match(
    rejected.instruction,
    /严禁在 exploreTargets.*重复派发已在 sessionState\.exploredUrls/u,
  );
  assert.match(
    rejected.instruction,
    /作为 cases\[\]\.entryUrl.*点击对应导航菜单\/链接进入目标模块/u,
  );
  assert.match(rejected.instruction, /同源链接 href/u);
  assert.ok(
    rejected.dispatchNotes.some(
      (note) =>
        note.includes('之前已探索') &&
        note.includes('请勿重复探索') &&
        note.includes('entryUrl'),
    ),
  );
});

test('P1.3: Coordinator.finalize fails zero-attempt empty-explore sessions with setup_failure while preserving P10, user_cancel, explored sessions, and plan-only runs', async () => {
  const runFinalize = async ({
    exploredUrls = [],
    signedOutExploredUrls,
    reason = 'normal',
    status = 'completed',
    taskIntent = 'flow',
    caseRows = [],
  }) => {
    const f = sessionFixture({
      phase: 'finalize',
      status: status === 'cancelled' ? 'cancelling' : 'running',
      terminationReason: reason === 'normal' ? null : reason,
    });
    f.run.effectiveConfig.taskIntent = taskIntent;
    f.state.session.exploredUrls = exploredUrls;
    if (signedOutExploredUrls !== undefined) {
      f.state.session.signedOutExploredUrls = signedOutExploredUrls;
    }
    const baseQuery = f.client.query.bind(f.client);
    f.client.query = async (sql, params = []) => {
      if (sql.includes('LEFT JOIN LATERAL')) {
        return { rows: caseRows, rowCount: caseRows.length };
      }
      if (sql.startsWith('UPDATE auth_profile_run_locks')) {
        return { rows: [], rowCount: 0 };
      }
      return baseQuery(sql, params);
    };
    f.coordinator.change = async (
      _client,
      current,
      nextStatus,
      nextPhase,
      nextReason,
      nextCompletion,
    ) => {
      Object.assign(f.run, {
        status: nextStatus,
        phase: nextPhase,
        terminationReason: nextReason,
        completion: nextCompletion,
        version: current.version + 1,
      });
      return f.run;
    };
    await f.coordinator.finalize(f.client, f.run, reason, status);
    return f;
  };

  // 1) 0 cases attempted + 0 exploredUrls + normal -> failed / setup_failure / none
  const emptyNormal = await runFinalize({
    exploredUrls: [],
    reason: 'normal',
    status: 'completed',
  });
  assert.equal(emptyNormal.run.status, 'failed');
  assert.equal(emptyNormal.run.terminationReason, 'setup_failure');
  assert.equal(emptyNormal.run.completion, 'none');
  assert.ok(
    emptyNormal.state.session.coverageGaps.some((gap) =>
      gap.includes('setup_failure'),
    ),
  );

  // 2) 0 cases attempted + exploredUrls non-empty + normal -> completed / normal / none
  const exploredNormal = await runFinalize({
    exploredUrls: ['https://fixture.test/'],
    reason: 'normal',
    status: 'completed',
  });
  assert.equal(exploredNormal.run.status, 'completed');
  assert.equal(exploredNormal.run.terminationReason, 'normal');
  assert.equal(exploredNormal.run.completion, 'none');

  // 3) user_cancel with 0 cases + 0 exploredUrls -> stays cancelled / user_cancel / none
  const cancelled = await runFinalize({
    exploredUrls: [],
    reason: 'user_cancel',
    status: 'cancelled',
  });
  assert.equal(cancelled.run.status, 'cancelled');
  assert.equal(cancelled.run.terminationReason, 'user_cancel');
  assert.equal(cancelled.run.completion, 'none');

  // 4) taskIntent='plan' with planned case, 0 attempted, 0 explored -> stays completed / normal / none
  const planOnly = await runFinalize({
    exploredUrls: [],
    reason: 'normal',
    status: 'completed',
    taskIntent: 'plan',
    caseRows: [{ id: randomUUID(), status: null, started: false }],
  });
  assert.equal(planOnly.run.status, 'completed');
  assert.equal(planOnly.run.terminationReason, 'normal');
  assert.equal(planOnly.run.completion, 'none');

  // 5) P10 compatibility: model_failure with exploredUrls -> completed / model_failure / partial
  const p10WithProgress = await runFinalize({
    exploredUrls: ['https://fixture.test/'],
    reason: 'model_failure',
    status: 'completed',
  });
  assert.equal(p10WithProgress.run.status, 'completed');
  assert.equal(p10WithProgress.run.terminationReason, 'model_failure');
  assert.equal(p10WithProgress.run.completion, 'partial');

  // 6) P10 compatibility: model_failure with 0 progress -> failed / model_failure / none
  const p10Empty = await runFinalize({
    exploredUrls: [],
    reason: 'model_failure',
    status: 'completed',
  });
  assert.equal(p10Empty.run.status, 'failed');
  assert.equal(p10Empty.run.terminationReason, 'model_failure');
  assert.equal(p10Empty.run.completion, 'none');
});

// Review p156 M3/L2: one shared rule (run-outcome.ts) for the run record and
// the session report; session-managed runs only.
test('M3: the shared terminal-reason rule', () => {
  const base = {
    status: 'completed',
    reason: 'normal',
    taskIntent: 'flow',
    attempted: 0,
    findings: 0,
    reachedPage: false,
    permissionQuestion: false,
  };
  assert.equal(sessionTerminalReason(base), 'setup_failure');
  for (const [change, expected] of [
    [{ reachedPage: true }, 'normal'],
    [{ attempted: 1 }, 'normal'],
    [{ findings: 1 }, 'normal'],
    [{ taskIntent: 'plan' }, 'normal'],
    [{ permissionQuestion: true }, 'normal'],
    [{ status: 'cancelled', reason: 'user_cancel' }, 'user_cancel'],
    [{ reason: 'model_failure' }, 'model_failure'],
    [{ reason: 'budget_limit' }, 'budget_limit'],
  ])
    assert.equal(sessionTerminalReason({ ...base, ...change }), expected);
  assert.equal(endedOnPermissionQuestion([WRITE_SCOPE_FROZEN_GAP]), true);
  assert.equal(
    endedOnPermissionQuestion(['其他缺口', NON_SUBMITTING_PERMISSION_GAP]),
    true,
  );
  assert.equal(endedOnPermissionQuestion(['其他缺口']), false);
});

test('M3: entry pages that only answered 4xx/5xx, permission-question endings and non-session runs', async () => {
  const runFinalize = async ({
    exploredUrls = [],
    reachable,
    plannerGaps,
    coverageGaps,
    withoutSession = false,
  }) => {
    const f = sessionFixture({ phase: 'finalize', status: 'running' });
    f.run.effectiveConfig.taskIntent = 'flow';
    f.state.session.exploredUrls = exploredUrls;
    if (plannerGaps) f.state.session.plannerGaps = plannerGaps;
    if (coverageGaps) f.state.session.coverageGaps = coverageGaps;
    const asked = [];
    const baseQuery = f.client.query.bind(f.client);
    f.client.query = async (sql, params = []) => {
      if (sql.includes('LEFT JOIN LATERAL')) return { rows: [], rowCount: 0 };
      if (sql.startsWith('UPDATE auth_profile_run_locks'))
        return { rows: [], rowCount: 0 };
      if (sql.includes('AS reached')) {
        asked.push(params);
        return { rows: [{ reached: reachable }], rowCount: 1 };
      }
      return baseQuery(sql, params);
    };
    if (withoutSession) f.coordinator.sessions.read = async () => null;
    f.coordinator.change = async (
      _client,
      current,
      nextStatus,
      nextPhase,
      nextReason,
      nextCompletion,
    ) => {
      Object.assign(f.run, {
        status: nextStatus,
        phase: nextPhase,
        terminationReason: nextReason,
        completion: nextCompletion,
        version: current.version + 1,
      });
      return f.run;
    };
    await f.coordinator.finalize(f.client, f.run, 'normal', 'completed');
    return { f, asked };
  };

  // The entry answered 502: explored, but no page was reached.
  const errorOnly = await runFinalize({
    exploredUrls: ['https://fixture.test/'],
    reachable: false,
  });
  assert.equal(errorOnly.asked.length, 1);
  assert.equal(errorOnly.f.run.status, 'failed');
  assert.equal(errorOnly.f.run.terminationReason, 'setup_failure');
  assert.equal(errorOnly.f.run.completion, 'none');
  assert.ok(
    errorOnly.f.state.session.coverageGaps.some((gap) =>
      gap.includes('setup_failure'),
    ),
    'the report and the run agree',
  );

  const reached = await runFinalize({
    exploredUrls: ['https://fixture.test/'],
    reachable: true,
  });
  assert.equal(reached.f.run.status, 'completed');
  assert.equal(reached.f.run.terminationReason, 'normal');

  // Ended on a permission question before exploring: keep its own reason.
  for (const gaps of [
    { plannerGaps: [WRITE_SCOPE_FROZEN_GAP] },
    { coverageGaps: [NON_SUBMITTING_PERMISSION_GAP] },
  ]) {
    const asked = await runFinalize({ ...gaps });
    assert.equal(asked.f.run.status, 'completed');
    assert.equal(asked.f.run.terminationReason, 'normal');
    assert.equal(asked.asked.length, 0);
  }

  // Not session-managed: the rule does not apply.
  const legacy = await runFinalize({ withoutSession: true });
  assert.equal(legacy.f.run.status, 'completed');
  assert.equal(legacy.f.run.terminationReason, 'normal');
});

test('L1: planner hrefs redact token-like path segments and stay within 200 characters', () => {
  const page = 'https://fixture.test/';
  assert.equal(
    plannerSameOriginHref(
      'https://fixture.test/invite/accept/9f8a7c6b5d4e3f2a1b0c9d8e7f6a5b4c?access_token=x#top',
      page,
    ),
    'https://fixture.test/invite/accept/[redacted]',
  );
  assert.equal(
    plannerSameOriginHref(
      'https://fixture.test/reset/123e4567-e89b-42d3-a456-426614174000/confirm',
      page,
    ),
    'https://fixture.test/reset/[redacted]/confirm',
  );
  assert.equal(
    plannerSameOriginHref(
      'https://fixture.test/share/aZ3kLm9QpR7sT2vW8xY1bC4d',
      page,
    ),
    'https://fixture.test/share/[redacted]',
  );
  assert.equal(
    plannerSameOriginHref(
      'https://fixture.test/s/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl',
      page,
    ),
    'https://fixture.test/s/[redacted]',
  );
  // Ordinary routes, slugs and short numeric IDs stay usable.
  for (const kept of [
    'https://fixture.test/system/config',
    'https://fixture.test/reports/report-2024-annual-summary-v2',
    'https://fixture.test/orders/10086/detail',
    'https://fixture.test/fix-13-malicious.html',
  ])
    assert.equal(plannerSameOriginHref(kept, page), kept);
  const long = plannerSameOriginHref(
    'https://fixture.test/' + 'section/'.repeat(60),
    page,
  );
  assert.equal(long.length, PLANNER_HREF_LIMIT);
  assert.equal(PLANNER_HREF_LIMIT, 200);
  assert.equal(isTokenLikePathSegment('user-management'), false);
  assert.equal(
    plannerSameOriginHref('https://other.test/a', page),
    undefined,
    'cross-origin links are not projected',
  );
});
