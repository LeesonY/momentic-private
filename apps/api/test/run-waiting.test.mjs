import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  MODEL_OUTAGE_STARTUP_NOTICE,
  RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
  RUN_MODEL_OUTAGE_MAX_WAIT_MS,
  RUN_WAITING_REASONS,
  parseContract,
} from '@localqa/contracts';
import {
  buildRunWaitingDto,
  decorateCreatedRun,
  decorateRunsWithWaiting,
  formatRunWaitingDurationZh,
} from '@localqa/storage';
import { createApiContext, Router } from '../dist/index.js';
import { registerRunRoutes } from '../dist/routes/runs.js';
import { registerSavedCaseRoutes } from '../dist/routes/savedCases.js';

const sampleReport = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/report.sample.json', import.meta.url),
    'utf8',
  ),
);
const baseRun = sampleReport.run;
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function makeRun(overrides = {}) {
  return parseContract('Run', {
    ...baseRun,
    id: uid(10),
    projectId: uid(1),
    creatorId: uid(3),
    status: 'running',
    phase: 'plan',
    completion: 'none',
    terminationReason: null,
    ...overrides,
  });
}

test('createApiContext keeps the scheduler slots and derives display-only waiting slots', async () => {
  const prevBrowser = process.env.BROWSER_SLOTS;
  const prevControl = process.env.CONTROL_SLOTS;
  const make = (options) =>
    createApiContext({
      connectionString: 'postgresql://localqa:unused@127.0.0.1:1/none',
      vault: {},
      ...options,
    });
  try {
    // The API Coordinator also admits run creation and the /internal/v1 claim
    // route: its slots must be exactly the pre-P15 values.
    process.env.BROWSER_SLOTS = '25';
    process.env.CONTROL_SLOTS = '6';
    const unset = make({});
    try {
      assert.equal(unset.coordinator.platformSlots, 4);
      assert.equal(unset.coordinator.projectSlots, 4);
      assert.equal(unset.coordinator.controlSlots, 1);
      assert.deepEqual(unset.waitingSlots, {
        platformSlots: 4,
        projectSlots: 4,
        controlSlots: 6,
      });
    } finally {
      await unset.db.close();
    }

    delete process.env.CONTROL_SLOTS;
    const byPlatform = make({ platformSlots: 15, projectSlots: 15 });
    try {
      assert.equal(byPlatform.coordinator.controlSlots, 1);
      assert.deepEqual(byPlatform.waitingSlots, {
        platformSlots: 15,
        projectSlots: 15,
        controlSlots: 15,
      });
    } finally {
      await byPlatform.db.close();
    }

    const byExplicit = make({
      platformSlots: 15,
      projectSlots: 15,
      controlSlots: 2,
    });
    try {
      assert.equal(byExplicit.coordinator.controlSlots, 1);
      assert.equal(byExplicit.waitingSlots.controlSlots, 2);
    } finally {
      await byExplicit.db.close();
    }
  } finally {
    if (prevBrowser === undefined) delete process.env.BROWSER_SLOTS;
    else process.env.BROWSER_SLOTS = prevBrowser;
    if (prevControl === undefined) delete process.env.CONTROL_SLOTS;
    else process.env.CONTROL_SLOTS = prevControl;
  }
});

test('buildRunWaitingDto formats all seven waiting reasons into contract-valid Chinese DTOs', () => {
  assert.ok(RUN_WAITING_REASONS.includes('auth_sign_in_busy'));
  const nowMs = Date.parse('2026-12-07T08:10:00.000Z');
  assert.equal(formatRunWaitingDurationZh(0), '不足 1 秒');
  assert.equal(formatRunWaitingDurationZh(45_000), '45 秒');
  assert.equal(formatRunWaitingDurationZh(270_000), '4 分 30 秒');
  assert.equal(formatRunWaitingDurationZh(720_000), '12 分钟');
  assert.equal(formatRunWaitingDurationZh(3_900_000), '1 小时 5 分钟');

  const outage = buildRunWaitingDto(
    {
      run_id: uid(10),
      reason: 'model_outage',
      subreason: 'open_cooldown',
      since: '2026-12-07T08:06:00.000Z',
      waited_ms: 240_000,
      cooldown_until: '2026-12-07T08:13:00.000Z',
      available_at: '2026-12-07T08:13:00.000Z',
      max_wait_ms: 3_600_000,
      deadline_at: '2026-12-07T09:06:00.000Z',
      model_outage_active: true,
    },
    nowMs,
  );
  assert.equal(outage?.reason, 'model_outage');
  assert.equal(outage?.maxWaitMs, RUN_MODEL_OUTAGE_MAX_WAIT_MS);
  assert.equal(outage?.waitedMs, 240_000);
  assert.equal(outage?.cooldownUntil, '2026-12-07T08:13:00.000Z');
  assert.equal(outage?.deadlineAt, '2026-12-07T09:06:00.000Z');
  assert.match(outage?.summary ?? '', /模型服务暂不可用/);
  assert.match(
    outage?.detail ?? '',
    /预计 3 分钟后.*已等待 4 分钟 \/ 最长 60 分钟/,
  );

  const halfOpen = buildRunWaitingDto(
    {
      run_id: uid(11),
      reason: 'model_outage',
      subreason: 'half_open_probe',
      since: '2026-12-07T08:05:00.000Z',
      waited_ms: 300_000,
      cooldown_until: '2026-12-07T08:11:30.000Z',
      available_at: '2026-12-07T08:11:30.000Z',
      max_wait_ms: 3_600_000,
      deadline_at: '2026-12-07T09:05:00.000Z',
      model_outage_active: true,
    },
    nowMs,
  );
  assert.match(halfOpen?.summary ?? '', /恢复探测中/);
  assert.match(halfOpen?.detail ?? '', /已等待 5 分钟 \/ 最长 60 分钟/);

  const awaitingProbe = buildRunWaitingDto(
    {
      run_id: uid(12),
      reason: 'model_outage',
      subreason: 'awaiting_probe',
      since: '2026-12-07T08:05:00.000Z',
      waited_ms: 300_000,
      cooldown_until: null,
      available_at: null,
      max_wait_ms: 3_600_000,
      deadline_at: '2026-12-07T09:05:00.000Z',
      model_outage_active: false,
    },
    nowMs,
  );
  assert.equal(awaitingProbe?.cooldownUntil, null);
  assert.match(awaitingProbe?.summary ?? '', /等待探测恢复/);
  assert.match(awaitingProbe?.detail ?? '', /冷却已到期/);

  const signInBusy = buildRunWaitingDto(
    {
      run_id: uid(13),
      reason: 'auth_sign_in_busy',
      subreason: 'sign_in_contention',
      since: '2026-12-07T08:08:00.000Z',
      waited_ms: 120_000,
      cooldown_until: null,
      available_at: '2026-12-07T08:10:15.000Z',
      max_wait_ms: 600_000,
      deadline_at: '2026-12-07T08:18:00.000Z',
      model_outage_active: false,
    },
    nowMs,
  );
  assert.equal(signInBusy?.reason, 'auth_sign_in_busy');
  assert.equal(signInBusy?.maxWaitMs, RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS);
  assert.equal(signInBusy?.waitedMs, 120_000);
  assert.equal(signInBusy?.availableAt, '2026-12-07T08:10:15.000Z');
  assert.equal(signInBusy?.deadlineAt, '2026-12-07T09:08:00.000Z');
  assert.equal(signInBusy?.cooldownUntil, null);
  assert.equal(signInBusy?.summary, '同一账号正被其他任务使用');
  assert.match(
    signInBusy?.detail ?? '',
    /正在登录，或独占运行占用.*预计 15 秒后重试登录；登录空闲后按队列顺序继续/u,
  );

  const cases = [
    ['auth_sign_in_busy', 'sign_in_contention', /同一账号正被其他任务使用/],
    ['exclusive_run', 'account_busy', /独占/],
    ['retry_backoff', 'transient_retry', /本次退避已等 30 秒/],
    ['control_slots_full', 'platform_control_slots', /控制槽位已满/],
    ['concurrency_reservation', 'project_slots', /项目并发配额已满/],
    ['concurrency_reservation', 'write_hold', /未决业务写入|前置业务写入/],
    ['browser_slots_full', 'platform_browser_slots', /浏览器槽位已满/],
  ];
  for (const [reason, subreason, pattern] of cases) {
    const dto = buildRunWaitingDto(
      {
        run_id: uid(20),
        reason,
        subreason,
        since: '2026-12-07T08:09:30.000Z',
        waited_ms: 30_000,
        cooldown_until: null,
        available_at:
          reason === 'retry_backoff' || reason === 'auth_sign_in_busy'
            ? '2026-12-07T08:11:00.000Z'
            : null,
        max_wait_ms:
          reason === 'auth_sign_in_busy'
            ? null
            : subreason === 'write_hold'
              ? 15_000
              : null,
        deadline_at:
          reason === 'auth_sign_in_busy'
            ? null
            : subreason === 'write_hold'
              ? '2026-12-07T08:09:45.000Z'
              : null,
        model_outage_active: false,
      },
      nowMs,
    );
    assert.equal(dto?.reason, reason);
    assert.match(`${dto?.summary} ${dto?.detail}`, pattern);
  }
});

test('GET /api/v1/runs issues 0 waiting queries for terminal pages and 1 batch query for active runs', async () => {
  const router = new Router();
  registerRunRoutes(router);
  const projectId = uid(1);
  const user = { id: uid(3) };

  const terminalA = makeRun({
    id: uid(101),
    status: 'completed',
    phase: 'finalize',
    completion: 'complete',
    terminationReason: 'normal',
  });
  const terminalB = makeRun({
    id: uid(102),
    status: 'failed',
    phase: 'execute',
    completion: 'none',
    terminationReason: 'model_failure',
  });
  const awaitingInput = makeRun({
    id: uid(103),
    status: 'awaiting_input',
    phase: 'plan',
  });

  let waitingQueries = [];
  const makeClient = (runsById, waitingRows) => ({
    async query(sql, params) {
      if (
        /^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) run_waiting_(read|source_read)$/.test(
          sql,
        )
      )
        return { rows: [] };
      if (sql.includes('AS role FROM projects')) {
        return { rows: [{ role: 'viewer' }] };
      }
      if (sql.startsWith('SELECT id FROM runs WHERE project_id = $1')) {
        return { rows: [...runsById.keys()].map((id) => ({ id })) };
      }
      if (
        sql.includes('id = ANY($2::uuid[])') &&
        sql.includes('AS dto, id FROM runs')
      ) {
        return {
          rows: params[1]
            .filter((id) => runsById.has(id))
            .map((id) => ({ id, dto: runsById.get(id) })),
        };
      }
      if (sql.includes('SELECT project_id FROM runs WHERE id = $1')) {
        const hit = runsById.get(params[0]);
        return { rows: hit ? [{ project_id: hit.projectId }] : [] };
      }
      if (sql.includes('AS dto FROM runs WHERE project_id=$1 AND id=$2')) {
        const hit = runsById.get(params[1]);
        return { rows: hit ? [{ dto: hit }] : [] };
      }
      if (sql.includes('run_waiting_sign_in_sources'))
        return {
          rows: waitingRows
            .filter((row) => row.reason === 'auth_sign_in_busy')
            .map((row) => ({
              run_id: row.run_id,
              has_contention: true,
              has_provider: false,
              provider_since: null,
              provider_available_at: null,
            })),
        };
      if (sql.includes('FROM run_waiting(')) {
        waitingQueries.push(params);
        return { rows: waitingRows };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  });

  // 1) All terminal / awaiting_input page -> 0 run_waiting SQL statements!
  const terminalMap = new Map([
    [terminalA.id, terminalA],
    [terminalB.id, terminalB],
    [awaitingInput.id, awaitingInput],
  ]);
  const listMatch = router.match('GET', '/api/v1/runs');
  const terminalRes = {};
  const terminalPage = await listMatch.handler({
    method: 'GET',
    pathname: '/api/v1/runs',
    params: listMatch.params,
    query: { projectId, limit: '20' },
    headers: { cookie: 'session=ok' },
    res: terminalRes,
    requestId: uid(900),
    api: {
      accountsRepo: { authenticate: async () => user },
      projectRepo: { get: async () => ({ id: projectId }) },
      coordinator: { platformSlots: 8, projectSlots: 8, controlSlots: 6 },
      db: {
        actor: async (_actor, fn) => fn(makeClient(terminalMap, [])),
      },
    },
  });
  assert.equal(terminalRes.statusCode, 200);
  assert.equal(waitingQueries.length, 0);
  assert.deepEqual(
    terminalPage.items.map((item) => item.waiting),
    [null, null, null],
  );

  // 2) Mixed active + terminal page -> exactly 1 batch run_waiting SQL query with active IDs only!
  const activeOutage = makeRun({
    id: uid(201),
    status: 'queued',
    phase: 'preflight',
  });
  const activeExclusive = makeRun({
    id: uid(202),
    status: 'running',
    phase: 'execute',
  });
  const activeSignInBusy = makeRun({
    id: uid(204),
    status: 'running',
    phase: 'explore',
  });
  const activeWorking = makeRun({
    id: uid(203),
    status: 'running',
    phase: 'execute',
  });
  const mixedMap = new Map([
    [activeOutage.id, activeOutage],
    [activeExclusive.id, activeExclusive],
    [activeSignInBusy.id, activeSignInBusy],
    [activeWorking.id, activeWorking],
    [terminalA.id, terminalA],
  ]);
  waitingQueries = [];
  const waitingRows = [
    {
      run_id: activeOutage.id,
      reason: 'model_outage',
      subreason: 'open_cooldown',
      since: '2026-12-07T08:00:00.000Z',
      waited_ms: 180_000,
      cooldown_until: '2026-12-07T08:05:00.000Z',
      available_at: '2026-12-07T08:05:00.000Z',
      max_wait_ms: 3_600_000,
      deadline_at: '2026-12-07T09:00:00.000Z',
      model_outage_active: true,
    },
    {
      run_id: activeExclusive.id,
      reason: 'exclusive_run',
      subreason: 'account_busy',
      since: '2026-12-07T08:02:00.000Z',
      waited_ms: 60_000,
      cooldown_until: null,
      available_at: null,
      max_wait_ms: null,
      deadline_at: null,
      model_outage_active: false,
    },
    {
      run_id: activeSignInBusy.id,
      reason: 'auth_sign_in_busy',
      subreason: 'sign_in_contention',
      since: '2026-12-07T08:08:00.000Z',
      waited_ms: 120_000,
      cooldown_until: null,
      available_at: '2026-12-07T08:10:15.000Z',
      max_wait_ms: null,
      deadline_at: null,
      model_outage_active: false,
    },
    {
      run_id: activeWorking.id,
      reason: null,
      subreason: null,
      since: null,
      waited_ms: 0,
      cooldown_until: null,
      available_at: null,
      max_wait_ms: null,
      deadline_at: null,
      model_outage_active: false,
    },
  ];
  const mixedClient = makeClient(mixedMap, waitingRows);
  const mixedRes = {};
  const mixedPage = await listMatch.handler({
    method: 'GET',
    pathname: '/api/v1/runs',
    params: listMatch.params,
    query: { projectId, limit: '20' },
    headers: { cookie: 'session=ok' },
    res: mixedRes,
    requestId: uid(901),
    api: {
      accountsRepo: { authenticate: async () => user },
      projectRepo: { get: async () => ({ id: projectId }) },
      coordinator: { platformSlots: 8, projectSlots: 4 },
      waitingSlots: { platformSlots: 8, projectSlots: 4, controlSlots: 6 },
      db: {
        actor: async (_actor, fn) => fn(mixedClient),
      },
    },
  });
  assert.equal(mixedRes.statusCode, 200);
  assert.equal(waitingQueries.length, 1);
  assert.deepEqual(waitingQueries[0], [
    projectId,
    [
      activeOutage.id,
      activeExclusive.id,
      activeSignInBusy.id,
      activeWorking.id,
    ],
    8,
    4,
    6,
  ]);
  assert.equal(mixedPage.items[0].waiting?.reason, 'model_outage');
  assert.equal(mixedPage.items[0].waiting?.maxWaitMs, 3_600_000);
  assert.equal(mixedPage.items[1].waiting?.reason, 'exclusive_run');
  assert.equal(mixedPage.items[2].waiting?.reason, 'auth_sign_in_busy');
  assert.equal(
    mixedPage.items[2].waiting?.maxWaitMs,
    RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
  );
  assert.equal(
    mixedPage.items[2].waiting?.deadlineAt,
    '2026-12-07T09:08:00.000Z',
  );
  assert.equal(mixedPage.items[2].waiting?.summary, '同一账号正被其他任务使用');
  assert.equal(mixedPage.items[3].waiting, null);
  assert.equal(mixedPage.items[4].waiting, null);

  // 3) GET /api/v1/runs/{runId} reuses the same batch query with [runId] (and 0 queries for terminal run)
  waitingQueries = [];
  const getActive = router.match('GET', `/api/v1/runs/${activeOutage.id}`);
  const detailRes = {};
  const detailRun = await getActive.handler({
    method: 'GET',
    pathname: `/api/v1/runs/${activeOutage.id}`,
    params: getActive.params,
    query: {},
    headers: { cookie: 'session=ok' },
    res: detailRes,
    requestId: uid(902),
    api: {
      accountsRepo: { authenticate: async () => user },
      coordinator: { platformSlots: 8, projectSlots: 4 },
      waitingSlots: { platformSlots: 8, projectSlots: 4, controlSlots: 6 },
      db: { actor: async (_actor, fn) => fn(mixedClient) },
    },
  });
  assert.equal(detailRes.statusCode, 200);
  assert.equal(waitingQueries.length, 1);
  assert.deepEqual(waitingQueries[0][1], [activeOutage.id]);
  assert.equal(detailRun.waiting?.reason, 'model_outage');

  waitingQueries = [];
  const getTerminal = router.match('GET', `/api/v1/runs/${terminalA.id}`);
  const termDetail = await getTerminal.handler({
    method: 'GET',
    pathname: `/api/v1/runs/${terminalA.id}`,
    params: getTerminal.params,
    query: {},
    headers: { cookie: 'session=ok' },
    res: {},
    requestId: uid(903),
    api: {
      accountsRepo: { authenticate: async () => user },
      coordinator: { platformSlots: 8, projectSlots: 4 },
      waitingSlots: { platformSlots: 8, projectSlots: 4, controlSlots: 6 },
      db: { actor: async (_actor, fn) => fn(mixedClient) },
    },
  });
  assert.equal(waitingQueries.length, 0);
  assert.equal(termDetail.waiting, null);
});

test('POST /api/v1/runs and POST /api/v1/regression-runs return exact startupNotice when model breaker is open and null otherwise', async () => {
  const router = new Router();
  registerRunRoutes(router);
  registerSavedCaseRoutes(router);

  const projectId = uid(1);
  const envId = uid(2);
  const user = { id: uid(3) };
  const modelId = uid(4);
  const createdRunId = uid(500);

  const runCreateScenario = async ({
    breakerOpen,
    preflightAlreadyRunning = false,
  }) => {
    const client = {
      async query(sql) {
        if (
          /^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) run_waiting_read$/.test(
            sql,
          )
        )
          return { rows: [] };
        if (sql.includes('AS role FROM projects'))
          return { rows: [{ role: 'operator' }] };
        if (sql.includes('SELECT 1 FROM projects')) return { rowCount: 1 };
        if (sql.includes('FROM project_members'))
          return { rows: [{ role: 'operator' }] };
        if (sql.includes('SELECT default_model_profile_id'))
          return { rows: [{ default_model_profile_id: modelId }] };
        if (sql.includes('SELECT 1 FROM model_profile_grants'))
          return { rowCount: 1 };
        if (sql.includes('JOIN model_profile_versions'))
          return { rows: [{ version: 1, status: 'ready' }] };
        if (sql.includes('FROM knowledge k')) return { rows: [] };
        if (sql.includes('FROM project_integrations')) return { rows: [] };
        if (sql.includes('FROM run_waiting(')) {
          if (!breakerOpen) {
            return {
              rows: [
                {
                  run_id: createdRunId,
                  reason: null,
                  subreason: null,
                  since: null,
                  waited_ms: 0,
                  cooldown_until: null,
                  available_at: null,
                  max_wait_ms: null,
                  deadline_at: null,
                  model_outage_active: false,
                },
              ],
            };
          }
          return {
            rows: [
              {
                run_id: createdRunId,
                reason: preflightAlreadyRunning ? null : 'model_outage',
                subreason: preflightAlreadyRunning ? null : 'open_cooldown',
                since: preflightAlreadyRunning
                  ? null
                  : '2026-12-07T08:10:00.000Z',
                waited_ms: 0,
                cooldown_until: preflightAlreadyRunning
                  ? null
                  : '2026-12-07T08:15:00.000Z',
                available_at: preflightAlreadyRunning
                  ? null
                  : '2026-12-07T08:15:00.000Z',
                max_wait_ms: preflightAlreadyRunning ? null : 3_600_000,
                deadline_at: preflightAlreadyRunning
                  ? null
                  : '2026-12-07T09:10:00.000Z',
                model_outage_active: true,
              },
            ],
          };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    };

    const match = router.match('POST', '/api/v1/runs');
    const res = {};
    const created = await match.handler({
      method: 'POST',
      pathname: '/api/v1/runs',
      params: match.params,
      query: {},
      headers: {
        cookie: 'session=ok',
        'idempotency-key': `create-${breakerOpen}-${preflightAlreadyRunning}`,
      },
      body: {
        projectId,
        environmentId: envId,
        targetUrl: 'http://fixture.local.test:8080/',
        brief: '检查登录与首页',
        actionPolicy: 'non_submitting',
      },
      res,
      requestId: uid(910),
      api: {
        accountsRepo: { authenticate: async () => user },
        configRepo: {
          get: async () => ({
            id: envId,
            projectId,
            name: 'fixture',
            baseUrl: 'http://fixture.local.test:8080/',
            allowedOrigins: ['http://fixture.local.test:8080'],
            excludedPaths: [],
            tlsPolicy: 'strict',
            defaultAuthProfileId: null,
            version: 1,
          }),
        },
        coordinator: {
          platformSlots: 4,
          projectSlots: 4,
          controlSlots: 4,
          start: async (_actor, _input, config) =>
            makeRun({
              id: createdRunId,
              projectId,
              status: 'queued',
              phase: 'preflight',
              effectiveConfig: config,
            }),
        },
        db: { actor: async (_actor, fn) => fn(client) },
      },
    });
    return { statusCode: res.statusCode, created };
  };

  // Closed breaker -> no startupNotice, no false alarm
  const healthy = await runCreateScenario({ breakerOpen: false });
  assert.equal(healthy.statusCode, 202);
  assert.equal(healthy.created.startupNotice, null);
  assert.equal(healthy.created.waiting, null);

  // Open breaker -> exact required Chinese notice + immediate model_outage waiting projection
  const tripped = await runCreateScenario({ breakerOpen: true });
  assert.equal(tripped.statusCode, 202);
  assert.equal(
    tripped.created.startupNotice,
    '模型服务暂不可用，任务会排队等待，最长 60 分钟',
  );
  assert.equal(tripped.created.startupNotice, MODEL_OUTAGE_STARTUP_NOTICE);
  assert.equal(tripped.created.waiting?.reason, 'model_outage');
  assert.equal(tripped.created.waiting?.maxWaitMs, 3_600_000);
  assert.equal(
    tripped.created.waiting?.cooldownUntil,
    '2026-12-07T08:15:00.000Z',
  );

  // Open breaker even if preflight was claimed in the race window -> startupNotice still present
  const raced = await runCreateScenario({
    breakerOpen: true,
    preflightAlreadyRunning: true,
  });
  assert.equal(raced.statusCode, 202);
  assert.equal(
    raced.created.startupNotice,
    '模型服务暂不可用，任务会排队等待，最长 60 分钟',
  );

  // decorateCreatedRun helper directly handles non-candidate runs without querying SQL
  let queried = 0;
  const completedDecorated = await decorateCreatedRun(
    {
      async query() {
        queried += 1;
        return { rows: [] };
      },
    },
    makeRun({
      status: 'completed',
      phase: 'finalize',
      completion: 'complete',
      terminationReason: 'normal',
    }),
  );
  assert.equal(queried, 0);
  assert.equal(completedDecorated.startupNotice, null);
  assert.equal(completedDecorated.waiting, null);

  // decorateRunsWithWaiting empty list executes 0 queries
  const emptyDecorated = await decorateRunsWithWaiting(
    {
      async query() {
        queried += 1;
        return { rows: [] };
      },
    },
    projectId,
    [],
  );
  assert.deepEqual(emptyDecorated, []);
  assert.equal(queried, 0);
});

test('a failing waiting query degrades to no waiting state under a savepoint, with a constant log code', async () => {
  const router = new Router();
  registerRunRoutes(router);
  const projectId = uid(1);
  const user = { id: uid(3) };
  const active = makeRun({ id: uid(301), status: 'running', phase: 'execute' });
  const sqls = [];
  const client = {
    async query(sql) {
      sqls.push(sql);
      if (
        /^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) run_waiting_read$/.test(
          sql,
        )
      )
        return { rows: [] };
      if (sql.includes('AS role FROM projects'))
        return { rows: [{ role: 'viewer' }] };
      if (sql.startsWith('SELECT id FROM runs WHERE project_id = $1'))
        return { rows: [{ id: active.id }] };
      if (
        sql.includes('id = ANY($2::uuid[])') &&
        sql.includes('AS dto, id FROM runs')
      )
        return { rows: [{ id: active.id, dto: active }] };
      if (sql.includes('FROM run_waiting(')) {
        const error = new Error('simulated planner failure');
        error.code = 'XX000';
        throw error;
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (line) => warnings.push(String(line));
  try {
    const match = router.match('GET', '/api/v1/runs');
    const res = {};
    const page = await match.handler({
      method: 'GET',
      pathname: '/api/v1/runs',
      params: match.params,
      query: { projectId, limit: '20' },
      headers: { cookie: 'session=ok' },
      res,
      requestId: uid(950),
      api: {
        accountsRepo: { authenticate: async () => user },
        projectRepo: { get: async () => ({ id: projectId }) },
        coordinator: { platformSlots: 4, projectSlots: 4 },
        db: { actor: async (_actor, fn) => fn(client) },
      },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(page.items[0].waiting, null);
  } finally {
    console.warn = originalWarn;
  }
  const waitingAt = sqls.findIndex((sql) => sql.includes('FROM run_waiting('));
  assert.equal(sqls[waitingAt - 1], 'SAVEPOINT run_waiting_read');
  assert.equal(sqls[waitingAt + 1], 'ROLLBACK TO SAVEPOINT run_waiting_read');
  assert.deepEqual(warnings, [
    JSON.stringify({ event: 'run.waiting.unavailable', code: 'XX000' }),
  ]);
  assert.ok(!warnings.join('').includes(active.id));
});

test('POST /runs/{id}/messages decorates after the write transaction and never fails or undoes it', async () => {
  const router = new Router();
  registerRunRoutes(router);
  const projectId = uid(1);
  const user = { id: uid(3) };
  const run = makeRun({ id: uid(401), status: 'running', phase: 'execute' });
  const transactions = [];
  const makeTxClient = (log) => ({
    async query(sql) {
      log.push(sql);
      if (
        /^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) run_waiting_read$/.test(
          sql,
        )
      )
        return { rows: [] };
      if (sql.includes('AS role FROM projects'))
        return { rows: [{ role: 'operator' }] };
      if (sql.includes('SELECT project_id FROM runs WHERE id = $1'))
        return { rows: [{ project_id: projectId }] };
      if (sql.includes('AS dto FROM runs WHERE project_id=$1 AND id=$2'))
        return { rows: [{ dto: run }] };
      if (sql.startsWith('UPDATE runs SET version'))
        return { rows: [], rowCount: 1 };
      if (sql.startsWith('INSERT INTO run_messages'))
        return { rows: [], rowCount: 1 };
      if (sql.startsWith('SELECT event_seq FROM runs'))
        return { rows: [{ event_seq: '7' }] };
      if (sql.startsWith('INSERT INTO run_events'))
        return { rows: [], rowCount: 1 };
      if (sql.includes('FROM run_waiting('))
        throw new Error('waiting unavailable');
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  });
  const originalWarn = console.warn;
  console.warn = () => {};
  let result;
  const res = {};
  try {
    const match = router.match('POST', `/api/v1/runs/${run.id}/messages`);
    result = await match.handler({
      method: 'POST',
      pathname: `/api/v1/runs/${run.id}/messages`,
      params: match.params,
      query: {},
      headers: { cookie: 'session=ok' },
      body: {
        text: '继续检查结账页',
        expectedContextVersion: run.contextVersion,
      },
      res,
      requestId: uid(951),
      api: {
        accountsRepo: { authenticate: async () => user },
        coordinator: { platformSlots: 4, projectSlots: 4 },
        db: {
          actor: async (_actor, fn) => {
            const log = [];
            transactions.push(log);
            return fn(makeTxClient(log));
          },
        },
      },
    });
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(res.statusCode, 202);
  assert.equal(result.waiting, null);
  assert.equal(transactions.length, 2);
  const [write, read] = transactions;
  assert.ok(write.some((sql) => sql.startsWith('INSERT INTO run_messages')));
  assert.ok(!write.some((sql) => sql.includes('run_waiting')));
  assert.ok(read.some((sql) => sql.includes('FROM run_waiting(')));
  assert.ok(!read.some((sql) => sql.startsWith('INSERT')));
});

test('decorateCommittedRun returns the created run without waiting state when its read transaction fails', async () => {
  const { decorateCommittedRun } = await import('../dist/routes/runs.js');
  const run = makeRun({ id: uid(402), status: 'queued', phase: 'preflight' });
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (line) => warnings.push(String(line));
  try {
    const out = await decorateCommittedRun(
      {
        actor: { userId: uid(3) },
        api: {
          coordinator: { platformSlots: 4, projectSlots: 4 },
          db: {
            actor: async () => {
              throw new Error('pool exhausted');
            },
          },
        },
      },
      run,
      true,
    );
    assert.equal(out.id, run.id);
    assert.equal(out.waiting, null);
    assert.equal(out.startupNotice, null);
  } finally {
    console.warn = originalWarn;
  }
  assert.deepEqual(warnings, [
    JSON.stringify({
      event: 'run.waiting.unavailable',
      code: 'DECORATE_FAILED',
    }),
  ]);
});
