// P15 run waiting-state projection, RLS isolation, and EXPLAIN verification
// against a disposable PostgreSQL 18 instance only.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import pg from 'pg';
import {
  MODEL_OUTAGE_STARTUP_NOTICE,
  RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
  RUN_MODEL_OUTAGE_MAX_WAIT_MS,
  parseContract,
} from '@localqa/contracts';
import {
  AccountsRepository,
  ConfigurationRepository,
  Database,
  ModelRepository,
  ProjectRepository,
  SecretVault,
  decorateCreatedRun,
  decorateRunsWithWaiting,
  migrate,
  readRunWaitingMap,
  claimTask,
} from '../dist/index.js';
import { createApiContext, Router } from '../../../apps/api/dist/index.js';
import { registerRunRoutes } from '../../../apps/api/dist/routes/runs.js';

const connection = process.env.LOCALQA_TEST_DATABASE_URL;
const uri = connection ? new URL(connection) : null;
if (!uri || uri.pathname !== '/localqa_p15') {
  throw new Error('P15_REQUIRES_DISPOSABLE_PG_ONLY');
}

const MIGRATIONS = new URL('../migrations/', import.meta.url);
const exampleRun = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/report.sample.json', import.meta.url),
    'utf8',
  ),
).run;

const ORIGIN = 'https://fixture.p15.test';
const EMPTY_BUDGET_USED = {
  activeSeconds: 0,
  actions: 0,
  modelCalls: 0,
  reproductions: 0,
  totalTokens: 0,
};

const randomPass = () => 'Aa1-' + randomBytes(12).toString('hex');

let root;
let db;
let vault;
let apiContext;
let accounts;
let projects;
let models;
let configs;

let adminActor;
let ownerUser;
let operatorUser;
let viewerUser;
let outsiderUser;

let projectA;
let projectB;
let envA;
let modelA;
let exclusiveAuthA;
let sharedAuthA;

const asActor = (u) => ({ userId: u.id });

function makeEffectiveConfig({
  profileId = modelA.id,
  concurrency = 2,
  authProfileVersion = null,
} = {}) {
  const bindings = Object.fromEntries(
    ['coordinator', 'explorer', 'executor', 'assertion', 'reproducer'].map(
      (role) => [role, { profileId, version: modelA.version }],
    ),
  );
  return {
    ...exampleRun.effectiveConfig,
    allowedOrigins: [ORIGIN],
    environmentVersion: 1,
    authProfileVersion,
    models: bindings,
    knowledgeVersionIds: [],
    budget: {
      ...exampleRun.effectiveConfig.budget,
      concurrency,
      maxActiveSeconds: 3600,
    },
  };
}

async function insertSeededRun({
  projectId = projectA.id,
  creatorId = operatorUser.id,
  status = 'running',
  phase = 'execute',
  executionMode = 'smoke',
  terminationReason = null,
  authProfileId = null,
  authProfileVersion = null,
  profileId = modelA.id,
  concurrency = 2,
  withSession = true,
  sessionDoc = { title: 'P15 会话测试', objective: 'check waiting' },
  createdOffsetSec = 0,
  updatedOffsetSec = 0,
} = {}) {
  const runId = randomUUID();
  const effective = makeEffectiveConfig({
    profileId,
    concurrency,
    authProfileVersion: authProfileId ? (authProfileVersion ?? 1) : null,
  });
  await root.query(
    `INSERT INTO runs (
       id, project_id, creator_id, display_url, status, phase, completion,
       termination_reason, context_version, version, effective_config,
       budget_used, execution_mode, environment_id, environment_version,
       auth_profile_id, auth_profile_version, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6, 'none',
       $7, 1, 1, $8,
       $9, $10, $11, $12,
       $13, $14,
       clock_timestamp() + ($15::int * interval '1 second'),
       clock_timestamp() + ($16::int * interval '1 second')
     )`,
    [
      runId,
      projectId,
      creatorId,
      `${ORIGIN}/`,
      status,
      phase,
      terminationReason,
      effective,
      EMPTY_BUDGET_USED,
      executionMode,
      projectId === projectA.id ? envA.id : null,
      projectId === projectA.id ? 1 : null,
      authProfileId,
      authProfileId ? (authProfileVersion ?? 1) : null,
      createdOffsetSec,
      updatedOffsetSec,
    ],
  );
  await root.query(
    'INSERT INTO run_budgets(project_id, run_id, limits, used) VALUES ($1, $2, $3, $4)',
    [projectId, runId, effective.budget, EMPTY_BUDGET_USED],
  );
  for (const role of [
    'coordinator',
    'explorer',
    'executor',
    'assertion',
    'reproducer',
  ]) {
    await root.query(
      'INSERT INTO run_model_bindings(project_id, run_id, role, profile_id, version) VALUES ($1, $2, $3, $4, $5)',
      [projectId, runId, role, profileId, modelA.version],
    );
  }
  if (withSession) {
    await root.query(
      'INSERT INTO run_sessions(project_id, run_id, document) VALUES ($1, $2, $3)',
      [projectId, runId, sessionDoc],
    );
  }
  return runId;
}

async function insertSeededCase({
  projectId = projectA.id,
  runId,
  requiresLogin = true,
} = {}) {
  const caseId = randomUUID();
  const doc = {
    id: caseId,
    runId,
    projectId,
    version: 1,
    title: '登录冒烟用例',
    summary: '检查受保护页面',
    preconditions: [],
    outline: [`Navigate ${ORIGIN}/`],
    criteria: [
      {
        id: 'main.visible',
        kind: 'element_visible',
        description: '主内容可见',
        sourceKind: 'generic_smoke',
        sourceRef: 'p15:main',
        locator: { by: 'role', value: 'main' },
      },
    ],
    requiresLogin,
  };
  await root.query(
    'INSERT INTO run_cases(id, project_id, run_id, document, criteria_hash) VALUES ($1, $2, $3, $4, $5)',
    [caseId, projectId, runId, doc, 'a'.repeat(64)],
  );
  return caseId;
}

async function insertSeededJob({
  projectId = projectA.id,
  runId,
  caseId = null,
  role = 'executor',
  status = 'queued',
  summary = 'execute',
  availableOffsetSec = -30,
  fencingToken = 0,
  finishedOffsetSec = -5,
  result = null,
  reserveConcurrency = false,
} = {}) {
  const jobId = randomUUID();
  const doc = {
    id: jobId,
    runId,
    role,
    status,
    caseId,
    attempt: 1,
    summary,
    elapsedSeconds: 0,
  };
  await root.query(
    `INSERT INTO jobs (
       id, project_id, run_id, case_id, unique_key, role, status, attempt,
       fencing_token, document, result, available_at, started_at, finished_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, 1,
       $8, $9, $10,
       clock_timestamp() + ($11::int * interval '1 second'),
       CASE WHEN $7 = 'running' THEN clock_timestamp() - interval '10 seconds' ELSE NULL END,
       CASE WHEN $7 IN ('succeeded','failed','cancelled','interrupted') THEN clock_timestamp() + ($12::int * interval '1 second') ELSE NULL END
     )`,
    [
      jobId,
      projectId,
      runId,
      caseId,
      `p15:${runId}:${jobId}`,
      role,
      status,
      fencingToken,
      doc,
      result,
      availableOffsetSec,
      finishedOffsetSec,
    ],
  );
  if (reserveConcurrency) {
    await root.query(
      `INSERT INTO budget_reservations (
         id, project_id, run_id, task_id, request_id, fencing_token, kind, reserved, status
       ) VALUES ($1, $2, $3, $4, $5, 1, 'concurrency', '{}'::jsonb, 'reserved')`,
      [randomUUID(), projectId, runId, jobId, randomUUID()],
    );
  }
  return jobId;
}

async function pgClockText(offsetSec) {
  return (
    await root.query(
      "SELECT (clock_timestamp() + ($1::int * interval '1 second'))::text AS ts",
      [offsetSec],
    )
  ).rows[0].ts;
}

async function insertReleasedLease({
  projectId = projectA.id,
  taskId,
  fencingToken = 1,
  releasedOffsetSec = -5,
} = {}) {
  await root.query(
    `INSERT INTO task_leases (
       id, project_id, task_id, worker_id, fencing_token, token_hash, lease_until, released_at
     ) VALUES (
       $1, $2, $3, 'p19-worker', $4, $5,
       clock_timestamp() + interval '45 seconds',
       clock_timestamp() + ($6::int * interval '1 second')
     )`,
    [
      randomUUID(),
      projectId,
      taskId,
      fencingToken,
      'b'.repeat(64),
      releasedOffsetSec,
    ],
  );
}

async function insertEndedAuthSession({
  projectId = projectA.id,
  runId,
  taskId,
  fencingToken = 1,
  authProfile = sharedAuthA,
} = {}) {
  await root.query(
    `INSERT INTO run_auth_scopes (
       project_id, run_id, auth_profile_id, auth_profile_version, context_version, auth_epoch, status
     ) VALUES ($1, $2, $3, $4, 1, 1, 'initializing')
     ON CONFLICT (project_id, run_id) DO NOTHING`,
    [projectId, runId, authProfile.id, authProfile.version],
  );
  await root.query(
    `INSERT INTO auth_execution_sessions (
       id, project_id, run_id, task_id, worker_id, fencing_token, context_version,
       context_id, auth_profile_id, auth_profile_version, auth_epoch, purpose,
       status, ended_at, end_reason, expires_at
     ) VALUES (
       $1, $2, $3, $4, 'p19-worker', $5, 1,
       $6, $7, $8, 1, 'initializer',
       'ended', clock_timestamp() - interval '5 seconds', 'interrupted',
       clock_timestamp() + interval '5 minutes'
     )`,
    [
      randomUUID(),
      projectId,
      runId,
      taskId,
      fencingToken,
      randomUUID(),
      authProfile.id,
      authProfile.version,
    ],
  );
}

before(async () => {
  await migrate(connection, MIGRATIONS);
  root = new pg.Pool({ connectionString: connection, max: 4 });
  vault = new SecretVault(1, new Map([[1, randomBytes(32)]]));
  db = new Database(connection);
  accounts = new AccountsRepository(db);
  projects = new ProjectRepository(db);
  models = new ModelRepository(db, vault);
  configs = new ConfigurationRepository(db, vault);

  const boot = await accounts.bootstrap({
    email: 'admin@p15.test',
    displayName: 'P15 Admin',
    password: randomPass(),
  });
  adminActor = { userId: boot.id };

  [ownerUser, operatorUser, viewerUser, outsiderUser] = await Promise.all([
    accounts.create(adminActor, {
      email: 'owner@p15.test',
      displayName: 'P15 Owner',
      password: randomPass(),
    }),
    accounts.create(adminActor, {
      email: 'operator@p15.test',
      displayName: 'P15 Operator',
      password: randomPass(),
    }),
    accounts.create(adminActor, {
      email: 'viewer@p15.test',
      displayName: 'P15 Viewer',
      password: randomPass(),
    }),
    accounts.create(adminActor, {
      email: 'outsider@p15.test',
      displayName: 'P15 Outsider',
      password: randomPass(),
    }),
  ]);

  projectA = await projects.create(adminActor, { name: 'P15 Project A' });
  await projects.replaceMembers(adminActor, projectA.id, {
    expectedVersion: projectA.version,
    members: [
      { userId: ownerUser.id, role: 'owner' },
      { userId: operatorUser.id, role: 'operator' },
      { userId: viewerUser.id, role: 'viewer' },
    ],
  });

  projectB = await projects.create(adminActor, { name: 'P15 Project B' });
  await projects.replaceMembers(adminActor, projectB.id, {
    expectedVersion: projectB.version,
    members: [{ userId: outsiderUser.id, role: 'owner' }],
  });

  modelA = await models.create(adminActor, {
    name: 'p15-primary-model',
    endpoint: 'https://model.p15.test/v1',
    configuredModelId: 'p15-chat',
    adapter: 'openai_compatible',
    dataBoundary: 'internal',
    apiKey: 'sk-' + randomBytes(16).toString('hex'),
  });
  modelA =
    (await models.recordProbe(adminActor, modelA.id, modelA.version, {
      status: 'ready',
      capabilities: {
        structuredOutput: true,
        nativeTools: true,
        imageInput: false,
      },
    })) ?? modelA;
  await models.grant(adminActor, projectA.id, modelA.id);
  await models.grant(adminActor, projectB.id, modelA.id);

  envA = await configs.createEnvironment(asActor(ownerUser), projectA.id, {
    name: 'P15 Env',
    baseUrl: `${ORIGIN}/`,
    allowedOrigins: [ORIGIN],
    excludedPaths: [],
    tlsPolicy: 'strict',
    defaultAuthProfileId: null,
  });

  exclusiveAuthA = await configs.createAuthProfile(
    asActor(ownerUser),
    projectA.id,
    {
      environmentId: envA.id,
      name: 'P15 Exclusive Login',
      mode: 'agent',
      sharingPolicy: 'exclusive_run',
      allowedOrigins: [ORIGIN],
      agentConfig: {
        loginUrl: `${ORIGIN}/login`,
        instructions: '使用 USERNAME 与 PASSWORD 登录',
        variables: [
          { name: 'USERNAME', sensitive: false },
          { name: 'PASSWORD', sensitive: true },
        ],
      },
      secretInput: {
        USERNAME: 'qa_user',
        PASSWORD: randomPass(),
      },
    },
  );

  sharedAuthA = await configs.createAuthProfile(
    asActor(ownerUser),
    projectA.id,
    {
      environmentId: envA.id,
      name: 'P19 Shared Agent Login',
      mode: 'agent',
      sharingPolicy: 'shared_state',
      allowedOrigins: [ORIGIN],
      agentConfig: {
        loginUrl: `${ORIGIN}/login`,
        instructions: '使用 USERNAME 与 PASSWORD 登录',
        variables: [
          { name: 'USERNAME', sensitive: false },
          { name: 'PASSWORD', sensitive: true },
        ],
      },
      secretInput: {
        USERNAME: 'qa_shared',
        PASSWORD: randomPass(),
      },
    },
  );

  apiContext = createApiContext({
    connectionString: connection,
    vault,
    serviceActor: adminActor,
    platformSlots: 2,
    projectSlots: 2,
    controlSlots: 2,
  });
});

after(async () => {
  await apiContext?.db.close();
  await db?.close();
  await root?.end();
});

async function resetRuntimeState() {
  await root.query(
    `TRUNCATE TABLE
       model_profile_circuit_breakers,
       auth_profile_login_breakers,
       run_model_outage_waits,
       auth_profile_run_locks,
       auth_execution_sessions,
       run_auth_scopes,
       budget_reservations,
       task_leases,
       jobs,
       run_cases,
       run_sessions,
       run_deletions,
       run_events,
       run_budgets,
       run_model_bindings,
       request_idempotency,
       runs
     CASCADE`,
  );
}

test('POST /api/v1/runs succeeds with exact startupNotice and immediate model_outage waiting when breaker is open, and viewer reads it under RLS', async () => {
  await resetRuntimeState();

  const router = new Router();
  registerRunRoutes(router);
  const createHandler = router.match('POST', '/api/v1/runs').handler;
  const getRunMatch = (id) => router.match('GET', `/api/v1/runs/${id}`);
  const listHandler = router.match('GET', '/api/v1/runs').handler;

  // Use authenticated actor context directly via requireAuth session cookie
  async function issueSessionCookie(userId) {
    const raw = randomBytes(32).toString('base64url');
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256').update(raw).digest('hex');
    await root.query(
      "INSERT INTO login_sessions(user_id, token_hash, expires_at) VALUES ($1, $2, clock_timestamp() + interval '1 hour')",
      [userId, hash],
    );
    return `session=${raw}`;
  }

  const operatorCookie = await issueSessionCookie(operatorUser.id);
  const viewerCookie = await issueSessionCookie(viewerUser.id);

  // 1) Healthy closed breaker -> 202, startupNotice: null, waiting: null
  const healthyRes = {};
  const healthyRun = await createHandler({
    api: apiContext,
    method: 'POST',
    pathname: '/api/v1/runs',
    params: {},
    query: {},
    headers: {
      cookie: operatorCookie,
      'idempotency-key': 'p15-healthy-create',
    },
    body: {
      projectId: projectA.id,
      environmentId: envA.id,
      targetUrl: `${ORIGIN}/`,
      brief: '正常模型下创建测试',
      actionPolicy: 'non_submitting',
    },
    res: healthyRes,
    requestId: randomUUID(),
  });
  assert.equal(healthyRes.statusCode, 202);
  assert.equal(healthyRun.startupNotice, null);
  assert.equal(healthyRun.waiting, null);

  // 2) Trip the model circuit breaker into 'open' state with 5-minute cooldown
  await root.query(
    `INSERT INTO model_profile_circuit_breakers (
       profile_id, state, consecutive_failures, trip_count,
       opened_at, cooldown_until, last_error_code, last_http_status
     ) VALUES (
       $1, 'open', 3, 2,
       clock_timestamp() - interval '10 seconds',
       clock_timestamp() + interval '5 minutes',
       'SERVICE_UNAVAILABLE', 503
     )`,
    [modelA.id],
  );

  const trippedRes = {};
  const trippedRun = await createHandler({
    api: apiContext,
    method: 'POST',
    pathname: '/api/v1/runs',
    params: {},
    query: {},
    headers: {
      cookie: operatorCookie,
      'idempotency-key': 'p15-tripped-create',
    },
    body: {
      projectId: projectA.id,
      environmentId: envA.id,
      targetUrl: `${ORIGIN}/`,
      brief: '模型熔断打开时创建测试',
      actionPolicy: 'non_submitting',
    },
    res: trippedRes,
    requestId: randomUUID(),
  });
  assert.equal(trippedRes.statusCode, 202);
  assert.equal(
    trippedRun.startupNotice,
    '模型服务暂不可用，任务会排队等待，最长 60 分钟',
  );
  assert.equal(trippedRun.startupNotice, MODEL_OUTAGE_STARTUP_NOTICE);
  assert.equal(trippedRun.waiting?.reason, 'model_outage');
  assert.equal(trippedRun.waiting?.maxWaitMs, RUN_MODEL_OUTAGE_MAX_WAIT_MS);
  assert.ok(trippedRun.waiting?.cooldownUntil);
  assert.ok(trippedRun.waiting?.deadlineAt);

  // 3) Ordinary non-admin project viewer reads GET /runs/:id and GET /runs under forced localqa_app RLS
  const detailMatch = getRunMatch(trippedRun.id);
  const viewerDetailRes = {};
  const viewerDetail = await detailMatch.handler({
    api: apiContext,
    method: 'GET',
    pathname: `/api/v1/runs/${trippedRun.id}`,
    params: detailMatch.params,
    query: {},
    headers: { cookie: viewerCookie },
    res: viewerDetailRes,
    requestId: randomUUID(),
  });
  assert.equal(viewerDetailRes.statusCode, 200);
  assert.equal(viewerDetail.waiting?.reason, 'model_outage');
  assert.equal(viewerDetail.waiting?.maxWaitMs, 3_600_000);
  assert.ok(viewerDetail.waiting?.cooldownUntil);
  // Ensure no secret material ever leaks into Run or RunWaiting
  assert.doesNotMatch(JSON.stringify(viewerDetail), /sk-|apiKey|ciphertext/i);

  const viewerListRes = {};
  const viewerPage = await listHandler({
    api: apiContext,
    method: 'GET',
    pathname: '/api/v1/runs',
    params: {},
    query: { projectId: projectA.id, limit: '10' },
    headers: { cookie: viewerCookie },
    res: viewerListRes,
    requestId: randomUUID(),
  });
  assert.equal(viewerListRes.statusCode, 200);
  const listedTripped = viewerPage.items.find((r) => r.id === trippedRun.id);
  assert.equal(listedTripped?.waiting?.reason, 'model_outage');

  // 4) Record closed + active outage wait in run_model_outage_waits and verify cumulative waitedMs + 60m cap
  await root.query(
    `INSERT INTO run_model_outage_waits (
       project_id, run_id, profile_id, waiting_since, exhausted_at, waited_seconds
     ) VALUES (
       $1, $2, $3,
       clock_timestamp() - interval '120 seconds',
       clock_timestamp() + interval '3180 seconds',
       300
     )`,
    [projectA.id, trippedRun.id, modelA.id],
  );
  const cumulative = await db.actor(asActor(viewerUser), (client) =>
    readRunWaitingMap(client, projectA.id, [trippedRun.id], {
      platformSlots: 2,
      projectSlots: 2,
      controlSlots: 2,
    }),
  );
  const cumWait = cumulative.get(trippedRun.id)?.waiting;
  assert.equal(cumWait?.reason, 'model_outage');
  // 300s prior + ~120s current = ~420,000 ms
  assert.ok(
    (cumWait?.waitedMs ?? 0) >= 419_000 && (cumWait?.waitedMs ?? 0) <= 430_000,
    `Expected cumulative waitedMs ~420000, got ${cumWait?.waitedMs}`,
  );
  assert.equal(cumWait?.maxWaitMs, 3_600_000);
});

test('waiting reasons, priority order, and multi-tenant RLS boundaries hold as non-admin viewer', async () => {
  await resetRuntimeState();

  // Holder run in Project A: a smoke session running a self-signing task on the exclusive account
  const holderRunId = await insertSeededRun({
    authProfileId: exclusiveAuthA.id,
    authProfileVersion: exclusiveAuthA.version,
  });
  const holderCaseId = await insertSeededCase({ runId: holderRunId });
  const holderJobId = await insertSeededJob({
    runId: holderRunId,
    caseId: holderCaseId,
    role: 'executor',
    status: 'running',
    summary: 'execute',
  });
  await root.query(
    `INSERT INTO run_auth_scopes (
       project_id, run_id, auth_profile_id, auth_profile_version,
       context_version, auth_epoch, status
     ) VALUES ($1, $2, $3, $4, 1, 1, 'initializing')`,
    [projectA.id, holderRunId, exclusiveAuthA.id, exclusiveAuthA.version],
  );
  const authSessionId = randomUUID();
  await root.query(
    `INSERT INTO auth_execution_sessions (
       id, project_id, run_id, task_id, worker_id, fencing_token, context_version,
       context_id, auth_profile_id, auth_profile_version, auth_epoch, purpose, status, expires_at
     ) VALUES (
       $1, $2, $3, $4, 'worker-a', 1, 1,
       $5, $6, $7, 1, 'initializer', 'active', clock_timestamp() + interval '5 minutes'
     )`,
    [
      authSessionId,
      projectA.id,
      holderRunId,
      holderJobId,
      randomUUID(),
      exclusiveAuthA.id,
      exclusiveAuthA.version,
    ],
  );
  const lockId = randomUUID();
  await root.query(
    `INSERT INTO auth_profile_run_locks (
       id, project_id, auth_profile_id, run_id, auth_session_id, auth_epoch, status, phase, held_at
     ) VALUES ($1, $2, $3, $4, $5, 1, 'held', 'initializing', clock_timestamp() - interval '40 seconds')`,
    [lockId, projectA.id, exclusiveAuthA.id, holderRunId, authSessionId],
  );

  // Confirm direct SELECT on auth_profile_run_locks as viewer returns 0 rows (admin-only RLS)
  const directLocks = await db.actor(asActor(viewerUser), (client) =>
    client.query('SELECT * FROM auth_profile_run_locks'),
  );
  assert.equal(directLocks.rowCount, 0);

  // Run whose ready task needs the same exclusive account
  const authBlockedRunId = await insertSeededRun({
    authProfileId: exclusiveAuthA.id,
    authProfileVersion: exclusiveAuthA.version,
  });
  const authBlockedCaseId = await insertSeededCase({ runId: authBlockedRunId });
  await insertSeededJob({
    runId: authBlockedRunId,
    caseId: authBlockedCaseId,
    role: 'executor',
    status: 'queued',
    summary: 'execute',
    availableOffsetSec: -25,
  });

  // Also saturate Project B's browser slots AND control slots (cross-project!)
  for (let i = 0; i < 2; i += 1) {
    const bBrowserRun = await insertSeededRun({
      projectId: projectB.id,
      creatorId: outsiderUser.id,
      withSession: false,
    });
    await insertSeededJob({
      projectId: projectB.id,
      runId: bBrowserRun,
      role: 'executor',
      status: 'running',
      summary: 'execute',
      reserveConcurrency: true,
    });

    const bControlRun = await insertSeededRun({
      projectId: projectB.id,
      creatorId: outsiderUser.id,
      phase: 'plan',
      withSession: false,
    });
    await insertSeededJob({
      projectId: projectB.id,
      runId: bControlRun,
      role: 'coordinator',
      status: 'running',
      summary: 'plan',
      reserveConcurrency: true,
    });
  }

  // Confirm viewer of Project A cannot directly see Project B's budget_reservations
  const visibleReservations = await db.actor(asActor(viewerUser), (client) =>
    client.query('SELECT * FROM budget_reservations'),
  );
  assert.equal(visibleReservations.rowCount, 0);

  // Seed remaining runs in Project A:
  // - retry_backoff run (available_at in future)
  const backoffRunId = await insertSeededRun({ phase: 'plan' });
  await insertSeededJob({
    runId: backoffRunId,
    role: 'coordinator',
    status: 'queued',
    summary: 'plan',
    availableOffsetSec: 90,
  });

  // - control_slots_full run (ready coordinator job while Project B holds 2/2 control slots)
  const controlFullRunId = await insertSeededRun({ phase: 'plan' });
  await insertSeededJob({
    runId: controlFullRunId,
    role: 'coordinator',
    status: 'queued',
    summary: 'plan',
    availableOffsetSec: -15,
  });

  // - browser_slots_full run (no auth profile, ready executor job while Project B holds 2/2 browser slots)
  const browserFullRunId = await insertSeededRun({ phase: 'execute' });
  const anonCaseId = await insertSeededCase({
    runId: browserFullRunId,
    requiresLogin: false,
  });
  await insertSeededJob({
    runId: browserFullRunId,
    caseId: anonCaseId,
    role: 'executor',
    status: 'queued',
    summary: 'execute',
    availableOffsetSec: -20,
  });

  // - concurrency_reservation (write_hold) run
  const writeHoldRunId = await insertSeededRun({ phase: 'finalize' });
  await insertSeededJob({
    runId: writeHoldRunId,
    role: 'finalizer',
    status: 'waiting',
    summary: 'finalize',
    result: {
      stage: 'finalize',
      finalizerWriteWait: {
        contextVersion: 1,
        fencingToken: 1,
        deadlineMs: Date.now() + 12_000,
        conclusion: { overview: 'ok', caseComments: [], coverageGaps: [] },
      },
    },
  });

  // Query ALL 6 runs in ONE batch call as non-admin viewer!
  const batchIds = [
    holderRunId,
    authBlockedRunId,
    backoffRunId,
    controlFullRunId,
    browserFullRunId,
    writeHoldRunId,
  ];
  const map1 = await db.actor(asActor(viewerUser), (client) =>
    readRunWaitingMap(client, projectA.id, batchIds, {
      platformSlots: 2,
      projectSlots: 2,
      controlSlots: 2,
    }),
  );

  // Holder has a running task -> waiting is null
  assert.equal(map1.get(holderRunId)?.waiting, null);
  // Project B holds 2/2 browser slots: claim admits no browser task at all,
  // so the slot reason wins over the exclusive account.
  assert.equal(
    map1.get(authBlockedRunId)?.waiting?.reason,
    'browser_slots_full',
  );
  // Retry backoff beats control_slots_full!
  assert.equal(map1.get(backoffRunId)?.waiting?.reason, 'retry_backoff');
  assert.ok(map1.get(backoffRunId)?.waiting?.availableAt);
  // Cross-project saturated control slots detected cleanly for viewer!
  assert.equal(
    map1.get(controlFullRunId)?.waiting?.reason,
    'control_slots_full',
  );
  // Cross-project saturated browser slots detected cleanly for viewer!
  assert.equal(
    map1.get(browserFullRunId)?.waiting?.reason,
    'browser_slots_full',
  );
  // Unsettled write hold detected as concurrency_reservation with 15s cap
  assert.equal(
    map1.get(writeHoldRunId)?.waiting?.reason,
    'concurrency_reservation',
  );
  assert.equal(map1.get(writeHoldRunId)?.waiting?.maxWaitMs, 15_000);

  // Zero cross-project leakage in any returned DTO
  const serialized = JSON.stringify([...map1.values()]);
  assert.equal(serialized.includes(projectB.id), false);

  // With free slots the real blocker is claimTask's exclusive-account queue:
  // the holder session runs a self-signing execute task on the same account.
  const freeSlots = { platformSlots: 10, projectSlots: 10, controlSlots: 10 };
  const map2 = await db.actor(asActor(viewerUser), (client) =>
    readRunWaitingMap(client, projectA.id, [authBlockedRunId], freeSlots),
  );
  assert.equal(map2.get(authBlockedRunId)?.waiting?.reason, 'exclusive_run');
  // Project-level concurrency quota (platformSlots = 4 > global_browser, but projectSlots = 1 <= project_browser)
  await root.query(
    `INSERT INTO budget_reservations (
       id, project_id, run_id, task_id, request_id, fencing_token, kind, reserved, status
     ) VALUES ($1, $2, $3, $4, $5, 1, 'concurrency', '{}'::jsonb, 'reserved')`,
    [randomUUID(), projectA.id, holderRunId, holderJobId, randomUUID()],
  );
  const map3 = await db.actor(asActor(viewerUser), (client) =>
    readRunWaitingMap(client, projectA.id, [browserFullRunId], {
      platformSlots: 10,
      projectSlots: 1,
      controlSlots: 10,
    }),
  );
  assert.equal(
    map3.get(browserFullRunId)?.waiting?.reason,
    'concurrency_reservation',
  );
  assert.match(
    map3.get(browserFullRunId)?.waiting?.summary ?? '',
    /项目并发配额已满/,
  );

  // Outsider (not a member of Project A) gets 0 rows from run_waiting(projectA.id, ...)
  const outsiderMap = await db.actor(asActor(outsiderUser), (client) =>
    readRunWaitingMap(client, projectA.id, batchIds, {
      platformSlots: 2,
      projectSlots: 2,
      controlSlots: 2,
    }),
  );
  assert.equal(outsiderMap.size, 0);

  // A held run lock alone is not a wait: claim does not read
  // auth_profile_run_locks (a busy lock fails the sign-in instead).
  await root.query(
    "UPDATE auth_profile_run_locks SET phase = 'granted' WHERE id = $1",
    [lockId],
  );
  await root.query(
    "UPDATE jobs SET status = 'succeeded', finished_at = clock_timestamp() WHERE id = $1",
    [holderJobId],
  );
  const map2b = await db.actor(asActor(viewerUser), (client) =>
    readRunWaitingMap(client, projectA.id, [authBlockedRunId], freeSlots),
  );
  assert.equal(map2b.get(authBlockedRunId)?.waiting, null);
});

test('batch list query executes O(1) SQL (0 on terminal page, 1 on active page) and uses indexed PG 18 plan under EXPLAIN (ANALYZE, BUFFERS)', async () => {
  await resetRuntimeState();

  // Bulk-seed 150 terminal runs + 600 historical jobs + 1,800 settled budget_reservations
  const effCfg = makeEffectiveConfig();
  const seededTerminals = await root.query(
    `WITH ins_runs AS (
       INSERT INTO runs (
         id, project_id, creator_id, display_url, status, phase, completion,
         termination_reason, context_version, version, effective_config,
         budget_used, execution_mode, environment_id, environment_version
       )
       SELECT
         gen_random_uuid(), $1::uuid, $2::uuid, $3, 'completed', 'finalize', 'complete',
         'normal', 1, 1, $4::jsonb, $5::jsonb, 'smoke', $6::uuid, 1
       FROM generate_series(1, 150)
       RETURNING id, project_id
     ),
     ins_budgets AS (
       INSERT INTO run_budgets(project_id, run_id, limits, used)
       SELECT project_id, id, $7::jsonb, $5::jsonb FROM ins_runs
     ),
     ins_jobs AS (
       INSERT INTO jobs (
         id, project_id, run_id, case_id, unique_key, role, status, attempt,
         document, available_at, started_at, finished_at
       )
       SELECT
         gen_random_uuid(), r.project_id, r.id, NULL,
         'p15-hist:' || r.id::text || ':' || seq::text,
         'executor', 'succeeded', 1,
         jsonb_build_object(
           'id', gen_random_uuid(),
           'runId', r.id,
           'role', 'executor',
           'status', 'succeeded',
           'caseId', NULL,
           'attempt', 1,
           'summary', 'execute',
           'elapsedSeconds', 12
         ),
         clock_timestamp() - interval '10 minutes',
         clock_timestamp() - interval '9 minutes',
         clock_timestamp() - interval '8 minutes'
       FROM ins_runs r CROSS JOIN generate_series(1, 4) AS seq
       RETURNING id, project_id, run_id
     ),
     ins_res AS (
       INSERT INTO budget_reservations (
         id, project_id, run_id, task_id, request_id, fencing_token,
         kind, reserved, charged, status
       )
       SELECT
         gen_random_uuid(), j.project_id, j.run_id, j.id, gen_random_uuid(), 1,
         'action', '{"actions":1}'::jsonb, '{"actions":1}'::jsonb, 'settled'
       FROM ins_jobs j CROSS JOIN generate_series(1, 3)
     )
     SELECT id FROM ins_runs`,
    [
      projectA.id,
      operatorUser.id,
      `${ORIGIN}/`,
      JSON.stringify(effCfg),
      JSON.stringify(EMPTY_BUDGET_USED),
      envA.id,
      JSON.stringify(effCfg.budget),
    ],
  );
  const terminalIds = seededTerminals.rows.map((r) => r.id);

  // Saturate 2 active browser slots in Project B
  for (let i = 0; i < 2; i += 1) {
    const busyRun = await insertSeededRun({
      projectId: projectB.id,
      creatorId: outsiderUser.id,
      withSession: false,
    });
    await insertSeededJob({
      projectId: projectB.id,
      runId: busyRun,
      role: 'executor',
      status: 'running',
      summary: 'execute',
      reserveConcurrency: true,
    });
  }

  // Seed 10 active waiting runs in Project A
  const activeIds = [];
  for (let i = 0; i < 10; i += 1) {
    const rid = await insertSeededRun({ status: 'running', phase: 'execute' });
    const cid = await insertSeededCase({ runId: rid, requiresLogin: false });
    await insertSeededJob({
      runId: rid,
      caseId: cid,
      role: 'executor',
      status: 'queued',
      summary: 'execute',
      availableOffsetSec: -10 - i,
    });
    activeIds.push(rid);
  }

  await root.query(
    'ANALYZE runs, jobs, budget_reservations, run_cases, run_sessions, run_deletions, model_profile_circuit_breakers, run_model_outage_waits, run_model_bindings',
  );

  // 1) Verify SQL count on terminal-only list vs 10-active-run list
  await db.actor(asActor(viewerUser), async (client) => {
    const origQuery = client.query.bind(client);
    let waitingSqlCount = 0;
    client.query = (...args) => {
      if (
        typeof args[0] === 'string' &&
        args[0].includes('FROM run_waiting(')
      ) {
        waitingSqlCount += 1;
      }
      return origQuery(...args);
    };

    const terminalDtos = terminalIds.slice(0, 20).map((id) =>
      parseContract('Run', {
        ...exampleRun,
        id,
        projectId: projectA.id,
        status: 'completed',
        phase: 'finalize',
        completion: 'complete',
        terminationReason: 'normal',
      }),
    );
    const decoratedTerminal = await decorateRunsWithWaiting(
      client,
      projectA.id,
      terminalDtos,
      { platformSlots: 2, projectSlots: 2, controlSlots: 2 },
    );
    assert.equal(waitingSqlCount, 0);
    assert.equal(
      decoratedTerminal.every((r) => r.waiting === null),
      true,
    );

    const activeDtos = activeIds.map((id) =>
      parseContract('Run', {
        ...exampleRun,
        id,
        projectId: projectA.id,
        status: 'running',
        phase: 'execute',
        completion: 'none',
        terminationReason: null,
      }),
    );
    const decoratedActive = await decorateRunsWithWaiting(
      client,
      projectA.id,
      activeDtos,
      { platformSlots: 2, projectSlots: 2, controlSlots: 2 },
    );
    assert.equal(waitingSqlCount, 1);
    assert.equal(
      decoratedActive.every((r) => r.waiting?.reason === 'browser_slots_full'),
      true,
    );

    const dummyCreated = await decorateCreatedRun(client, activeDtos[0], {
      platformSlots: 2,
      projectSlots: 2,
      controlSlots: 2,
    });
    assert.equal(waitingSqlCount, 2);
    assert.equal(dummyCreated.waiting?.reason, 'browser_slots_full');
  });

  // 2) Capture real EXPLAIN (ANALYZE, BUFFERS) as non-admin viewer + inner SECURITY DEFINER plan
  const fnExplain = await db.actor(asActor(viewerUser), async (client) => {
    const fnPlan = await client.query(
      `EXPLAIN (ANALYZE, BUFFERS)
       SELECT run_id, reason, subreason, since, waited_ms, cooldown_until, available_at, max_wait_ms, deadline_at, model_outage_active
       FROM run_waiting($1::uuid, $2::uuid[], 2, 2, 2)`,
      [projectA.id, activeIds],
    );
    return fnPlan.rows.map((r) => r['QUERY PLAN']).join('\n');
  });

  const bodyPlan = await root.query(
    `EXPLAIN (ANALYZE, BUFFERS)
     WITH visible AS (
       SELECT r.id, r.project_id, r.status, r.termination_reason
       FROM public.runs r
       WHERE r.project_id = $1::uuid
         AND r.id = ANY($2::uuid[])
         AND NOT EXISTS (
           SELECT 1 FROM public.run_deletions d
           WHERE d.project_id = r.project_id AND d.run_id = r.id
         )
     ),
     slot_counts AS (
       SELECT
         count(*) FILTER (WHERE j.role NOT IN ('coordinator', 'finalizer'))::integer AS global_browser,
         count(*) FILTER (WHERE j.role IN ('coordinator', 'finalizer'))::integer AS global_control
       FROM public.budget_reservations b
       JOIN public.jobs j
         ON j.project_id = b.project_id AND j.run_id = b.run_id AND j.id = b.task_id
       WHERE b.kind = 'concurrency' AND b.status = 'reserved' AND j.status = 'running'
     )
     SELECT v.id, sc.global_browser, sc.global_control,
       (SELECT count(*)::int FROM public.jobs j WHERE j.project_id = v.project_id AND j.run_id = v.id AND j.status = 'queued') AS queued_jobs
     FROM visible v CROSS JOIN slot_counts sc`,
    [projectA.id, activeIds],
  );
  const bodyExplain = bodyPlan.rows.map((r) => r['QUERY PLAN']).join('\n');

  console.log(
    '=== P15 EXPLAIN (ANALYZE, BUFFERS) run_waiting(10 active runs as localqa_app viewer) ===\n' +
      fnExplain,
  );
  console.log(
    '=== P15 EXPLAIN (ANALYZE, BUFFERS) inner indexed batch plan ===\n' +
      bodyExplain,
  );

  assert.match(fnExplain, /Execution Time:/);
  assert.doesNotMatch(bodyExplain, /Seq Scan on budget_reservations/);
  assert.doesNotMatch(bodyExplain, /Seq Scan on jobs/);
  assert.match(bodyExplain, /budget_reservations_active_concurrency/);
});

// ---- Agreement with the scheduler: a shown reason is a gate claim applies ----

const SLOTS2 = { platformSlots: 2, projectSlots: 2, controlSlots: 2 };
const CLAIM_SLOT_SQL =
  "SELECT count(*) FILTER(WHERE j.role NOT IN ('coordinator','finalizer'))::int children,count(*) FILTER(WHERE j.role NOT IN ('coordinator','finalizer') AND b.project_id=$1)::int project,count(*) FILTER(WHERE j.role IN ('coordinator','finalizer'))::int control FROM budget_reservations b JOIN jobs j ON j.project_id=b.project_id AND j.run_id=b.run_id AND j.id=b.task_id WHERE b.kind='concurrency' AND b.status='reserved' AND j.status='running'";

/** Coordinator.claim admission plus claimTask's candidate scan, rolled back. */
async function claimCandidate(projectId, slots = SLOTS2) {
  const client = await root.connect();
  try {
    await client.query('BEGIN');
    const s = (await client.query(CLAIM_SLOT_SQL, [projectId])).rows[0];
    const admission = {
      children:
        s.children < slots.platformSlots && s.project < slots.projectSlots,
      control: s.control < slots.controlSlots,
    };
    let captured;
    const scanOnly = {
      query: async (text, params) => {
        const result = await client.query(text, params);
        if (captured === undefined) {
          captured = result.rows[0] ?? null;
          throw new Error('SCAN_ONLY');
        }
        return result;
      },
    };
    try {
      await claimTask(
        scanOnly,
        { projectId, workerId: 'p15-scan' },
        45,
        admission,
        true,
      );
    } catch (error) {
      if (error.message !== 'SCAN_ONLY') throw error;
    }
    return captured ?? null;
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

async function holdAccountLock(holderRunId, holderJobId, phase) {
  await root.query(
    "INSERT INTO run_auth_scopes (project_id, run_id, auth_profile_id, auth_profile_version, context_version, auth_epoch, status) VALUES ($1, $2, $3, $4, 1, 1, 'initializing')",
    [projectA.id, holderRunId, exclusiveAuthA.id, exclusiveAuthA.version],
  );
  const sessionId = randomUUID();
  await root.query(
    "INSERT INTO auth_execution_sessions (id, project_id, run_id, task_id, worker_id, fencing_token, context_version, context_id, auth_profile_id, auth_profile_version, auth_epoch, purpose, status, expires_at) VALUES ($1, $2, $3, $4, 'worker-a', 1, 1, $5, $6, $7, 1, 'initializer', 'active', clock_timestamp() + interval '5 minutes')",
    [
      sessionId,
      projectA.id,
      holderRunId,
      holderJobId,
      randomUUID(),
      exclusiveAuthA.id,
      exclusiveAuthA.version,
    ],
  );
  await root.query(
    "INSERT INTO auth_profile_run_locks (id, project_id, auth_profile_id, run_id, auth_session_id, auth_epoch, status, phase, held_at) VALUES ($1, $2, $3, $4, $5, 1, 'held', $6, clock_timestamp() - interval '40 seconds')",
    [
      randomUUID(),
      projectA.id,
      exclusiveAuthA.id,
      holderRunId,
      sessionId,
      phase,
    ],
  );
}

async function loginTaskRun() {
  const runId = await insertSeededRun({
    authProfileId: exclusiveAuthA.id,
    authProfileVersion: exclusiveAuthA.version,
  });
  const caseId = await insertSeededCase({ runId });
  const jobId = await insertSeededJob({
    runId,
    caseId,
    role: 'executor',
    status: 'queued',
    summary: 'execute',
    availableOffsetSec: -20,
  });
  return { runId, jobId };
}

async function fillProjectBSlots(role, summary) {
  for (let i = 0; i < 2; i += 1) {
    const runId = await insertSeededRun({
      projectId: projectB.id,
      creatorId: outsiderUser.id,
      withSession: false,
      phase: role === 'coordinator' ? 'plan' : 'execute',
    });
    await insertSeededJob({
      projectId: projectB.id,
      runId,
      role,
      status: 'running',
      summary,
      reserveConcurrency: true,
    });
  }
}

test('every shown waiting reason agrees with what claimTask would do', async () => {
  const scenarios = [
    {
      name: 'a regression initializer holds the lock (initializing): not a wait, claim takes the task',
      expect: null,
      claims: true,
      setup: async () => {
        const holder = await insertSeededRun({
          executionMode: 'regression',
          withSession: false,
          authProfileId: exclusiveAuthA.id,
          authProfileVersion: exclusiveAuthA.version,
          phase: 'auth',
        });
        const holderJob = await insertSeededJob({
          runId: holder,
          role: 'executor',
          status: 'running',
          summary: 'auth',
        });
        await holdAccountLock(holder, holderJob, 'initializing');
        return loginTaskRun();
      },
    },
    {
      name: 'a regression run keeps the lock granted: not a wait, claim takes the task',
      expect: null,
      claims: true,
      setup: async () => {
        const holder = await insertSeededRun({
          executionMode: 'regression',
          withSession: false,
          authProfileId: exclusiveAuthA.id,
          authProfileVersion: exclusiveAuthA.version,
        });
        const authJob = await insertSeededJob({
          runId: holder,
          role: 'executor',
          status: 'succeeded',
          summary: 'auth',
        });
        await insertSeededJob({
          runId: holder,
          role: 'executor',
          status: 'running',
          summary: 'execute',
        });
        await holdAccountLock(holder, authJob, 'granted');
        return loginTaskRun();
      },
    },
    {
      name: 'another session runs a self-signing task: exclusive_run, claim holds back',
      expect: 'exclusive_run',
      claims: false,
      setup: async () => {
        const holder = await insertSeededRun({
          authProfileId: exclusiveAuthA.id,
          authProfileVersion: exclusiveAuthA.version,
        });
        const caseId = await insertSeededCase({ runId: holder });
        await insertSeededJob({
          runId: holder,
          caseId,
          role: 'executor',
          status: 'running',
          summary: 'execute',
        });
        return loginTaskRun();
      },
    },
    {
      name: 'browser slots full and the account busy: the slots are the reason',
      expect: 'browser_slots_full',
      claims: false,
      setup: async () => {
        await fillProjectBSlots('executor', 'execute');
        const holder = await insertSeededRun({
          authProfileId: exclusiveAuthA.id,
          authProfileVersion: exclusiveAuthA.version,
        });
        const caseId = await insertSeededCase({ runId: holder });
        await insertSeededJob({
          runId: holder,
          caseId,
          role: 'executor',
          status: 'running',
          summary: 'execute',
        });
        return loginTaskRun();
      },
    },
    {
      name: 'breaker cooldown over and no probe yet: model_outage awaiting the probe, no expired cooldown',
      expect: 'model_outage',
      claims: true,
      cooldownUntil: null,
      summary: /等待探测恢复/,
      setup: async () => {
        await root.query(
          "INSERT INTO model_profile_circuit_breakers(profile_id,state,consecutive_failures,trip_count,opened_at,cooldown_until) VALUES ($1,'open',3,1,clock_timestamp()-interval '5 minutes',clock_timestamp()-interval '10 seconds')",
          [modelA.id],
        );
        const runId = await insertSeededRun({ phase: 'plan' });
        const jobId = await insertSeededJob({
          runId,
          role: 'coordinator',
          status: 'queued',
          summary: 'plan',
        });
        await root.query(
          "INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waiting_since,exhausted_at,waited_seconds) VALUES ($1,$2,$3,clock_timestamp()-interval '4 minutes',clock_timestamp()+interval '56 minutes',0)",
          [projectA.id, runId, modelA.id],
        );
        return { runId, jobId };
      },
    },
    {
      name: 'breaker cooling: model_outage with the live cooldown, claim holds back',
      expect: 'model_outage',
      claims: false,
      setup: async () => {
        await root.query(
          "INSERT INTO model_profile_circuit_breakers(profile_id,state,consecutive_failures,trip_count,opened_at,cooldown_until) VALUES ($1,'open',3,1,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '4 minutes')",
          [modelA.id],
        );
        const runId = await insertSeededRun({ phase: 'plan' });
        const jobId = await insertSeededJob({
          runId,
          role: 'coordinator',
          status: 'queued',
          summary: 'plan',
        });
        return { runId, jobId };
      },
    },
    {
      name: 'control slots full: control_slots_full, claim holds back',
      expect: 'control_slots_full',
      claims: false,
      setup: async () => {
        await fillProjectBSlots('coordinator', 'plan');
        const runId = await insertSeededRun({
          phase: 'plan',
          status: 'queued',
        });
        const jobId = await insertSeededJob({
          runId,
          role: 'coordinator',
          status: 'queued',
          summary: 'plan',
        });
        return { runId, jobId };
      },
    },
    {
      name: 'plan retry 90 s later: retry_backoff',
      expect: 'retry_backoff',
      claims: false,
      setup: async () => {
        const runId = await insertSeededRun({ phase: 'plan' });
        await insertSeededJob({
          runId,
          role: 'coordinator',
          status: 'failed',
          summary: 'plan',
        });
        const jobId = await insertSeededJob({
          runId,
          role: 'coordinator',
          status: 'queued',
          summary: 'plan',
          availableOffsetSec: 90,
        });
        return { runId, jobId };
      },
    },
    {
      name: 'sign-in contention 15 s later: auth_sign_in_busy, claim holds back',
      expect: 'auth_sign_in_busy',
      claims: false,
      summary: /同一账号正被其他任务使用/,
      setup: async () => {
        const runId = await insertSeededRun({
          phase: 'explore',
          authProfileId: sharedAuthA.id,
          authProfileVersion: sharedAuthA.version,
        });
        const contentionSince = await pgClockText(-90);
        const jobId = await insertSeededJob({
          runId,
          role: 'explorer',
          status: 'queued',
          summary: 'explore',
          availableOffsetSec: 15,
          fencingToken: 1,
          result: {
            signInRetry: {
              lastCode: 'RATE_LIMITED',
              contentionSince,
              providerRetries: 0,
            },
          },
        });
        await insertReleasedLease({
          taskId: jobId,
          fencingToken: 1,
          releasedOffsetSec: -1,
        });
        return { runId, jobId };
      },
    },
    {
      name: 'a stale reserved concurrency row of a finished task is ignored',
      expect: null,
      claims: true,
      setup: async () => {
        const runId = await insertSeededRun({ phase: 'plan' });
        await insertSeededJob({
          runId,
          role: 'coordinator',
          status: 'succeeded',
          summary: 'preflight',
          reserveConcurrency: true,
        });
        const jobId = await insertSeededJob({
          runId,
          role: 'coordinator',
          status: 'queued',
          summary: 'plan',
        });
        return { runId, jobId };
      },
    },
    {
      name: 'nothing blocks: no waiting state, claim takes the task',
      expect: null,
      claims: true,
      setup: async () => {
        const runId = await insertSeededRun({ withSession: false });
        const jobId = await insertSeededJob({
          runId,
          role: 'executor',
          status: 'queued',
          summary: 'execute',
        });
        return { runId, jobId };
      },
    },
  ];
  for (const scenario of scenarios) {
    await resetRuntimeState();
    const { runId, jobId } = await scenario.setup();
    const map = await db.actor(asActor(viewerUser), (client) =>
      readRunWaitingMap(client, projectA.id, [runId], SLOTS2),
    );
    const waiting = map.get(runId)?.waiting ?? null;
    assert.equal(waiting?.reason ?? null, scenario.expect, scenario.name);
    if ('cooldownUntil' in scenario)
      assert.equal(
        waiting?.cooldownUntil ?? null,
        scenario.cooldownUntil,
        scenario.name,
      );
    if (scenario.summary)
      assert.match(waiting?.summary ?? '', scenario.summary, scenario.name);
    const candidate = await claimCandidate(projectA.id, SLOTS2);
    assert.equal(candidate?.id === jobId, scenario.claims, scenario.name);
  }
});

test('credential breakers are persisted once for the exact auth-profile version', async () => {
  await resetRuntimeState();
  const sourceSessionId = randomUUID();
  const insert = `INSERT INTO auth_profile_login_breakers(
       project_id,auth_profile_id,auth_profile_version,reason_code,source_session_id
     ) VALUES($1,$2,$3,'invalid_credentials',$4) ON CONFLICT DO NOTHING`;
  await root.query(insert, [
    projectA.id,
    exclusiveAuthA.id,
    exclusiveAuthA.version,
    sourceSessionId,
  ]);
  await root.query(insert, [
    projectA.id,
    exclusiveAuthA.id,
    exclusiveAuthA.version,
    randomUUID(),
  ]);
  const rows = await root.query(
    `SELECT auth_profile_version,reason_code,source_session_id
     FROM auth_profile_login_breakers
     WHERE project_id=$1 AND auth_profile_id=$2`,
    [projectA.id, exclusiveAuthA.id],
  );
  assert.deepEqual(rows.rows, [
    {
      auth_profile_version: exclusiveAuthA.version,
      reason_code: 'invalid_credentials',
      source_session_id: sourceSessionId,
    },
  ]);
});

test('run_waiting keeps its plan across repeated calls on one pooled connection', async () => {
  await resetRuntimeState();
  const fn = (
    await root.query(
      "SELECT proconfig FROM pg_proc WHERE proname = 'run_waiting'",
    )
  ).rows[0];
  assert.ok(fn.proconfig.includes('plan_cache_mode=force_custom_plan'));

  // 60 active runs with 12 jobs each, some running with concurrency rows.
  const cfg = makeEffectiveConfig();
  const ids = (
    await root.query(
      "INSERT INTO runs (id, project_id, creator_id, display_url, status, phase, completion, context_version, version, effective_config, budget_used, execution_mode) SELECT gen_random_uuid(), $1, $2, $3, CASE WHEN g % 2 = 0 THEN 'running' ELSE 'queued' END, 'execute', 'none', 1, 1, $4, $5, 'smoke' FROM generate_series(1, 60) g RETURNING id",
      [projectA.id, operatorUser.id, ORIGIN + '/', cfg, EMPTY_BUDGET_USED],
    )
  ).rows.map((row) => row.id);
  await root.query(
    'INSERT INTO run_budgets(project_id, run_id, limits, used) SELECT project_id, id, $2, $3 FROM runs WHERE project_id = $1',
    [projectA.id, cfg.budget, EMPTY_BUDGET_USED],
  );
  await root.query(
    "INSERT INTO run_model_bindings(project_id, run_id, role, profile_id, version) SELECT r.project_id, r.id, role, $2, $3 FROM runs r, unnest(ARRAY['coordinator','explorer','executor','assertion','reproducer']) role WHERE r.project_id = $1",
    [projectA.id, modelA.id, modelA.version],
  );
  await root.query(
    'INSERT INTO run_sessions(project_id, run_id, document) SELECT project_id, id, $2 FROM runs WHERE project_id = $1',
    [projectA.id, { title: 'p15 plan', objective: 'plan cache' }],
  );
  await root.query(
    "INSERT INTO jobs (id, project_id, run_id, unique_key, role, status, attempt, document, available_at) SELECT s.jid, s.project_id, s.id, 'p15-plan:' || s.jid, 'executor', CASE WHEN s.g <= 8 THEN 'succeeded' WHEN s.g = 9 AND s.n % 5 = 0 THEN 'running' ELSE 'queued' END, 1, jsonb_build_object('id', s.jid, 'runId', s.id, 'role', 'executor', 'status', 'queued', 'caseId', null, 'attempt', 1, 'summary', 'execute', 'elapsedSeconds', 0), clock_timestamp() - interval '1 minute' FROM (SELECT gen_random_uuid() jid, r.project_id, r.id, g, row_number() OVER () n FROM runs r, generate_series(1, 12) g WHERE r.project_id = $1) s",
    [projectA.id],
  );
  await root.query(
    "INSERT INTO budget_reservations (id, project_id, run_id, task_id, request_id, fencing_token, kind, reserved, status) SELECT gen_random_uuid(), project_id, run_id, id, gen_random_uuid(), 1, 'concurrency', '{}'::jsonb, CASE WHEN status = 'running' THEN 'reserved' ELSE 'released' END FROM jobs WHERE project_id = $1 AND status IN ('running', 'succeeded')",
    [projectA.id],
  );
  // A breaker open elsewhere keeps the outage branches evaluated.
  const other = await models.create(adminActor, {
    name: 'p15-plan-other',
    endpoint: 'https://model-other.p15.test/v1',
    configuredModelId: 'p15-other',
    adapter: 'openai_compatible',
    dataBoundary: 'internal',
    apiKey: 'sk-' + randomBytes(16).toString('hex'),
  });
  await root.query(
    "INSERT INTO model_profile_circuit_breakers(profile_id,state,consecutive_failures,trip_count,opened_at,cooldown_until) VALUES ($1,'open',3,1,clock_timestamp(),clock_timestamp()+interval '10 minutes')",
    [other.id],
  );
  await root.query(
    'ANALYZE runs, jobs, budget_reservations, run_sessions, run_model_bindings',
  );

  // One connection, as the API's pool reuses it: the sixth execution is where
  // a cached generic plan would take over.
  const client = new pg.Client({ connectionString: connection });
  await client.connect();
  const hits = [];
  try {
    for (let i = 0; i < 10; i += 1) {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE localqa_app');
      await client.query("SELECT set_config('localqa.actor_id', $1, true)", [
        viewerUser.id,
      ]);
      const plan = (
        await client.query(
          'EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM run_waiting($1::uuid, $2::uuid[], 15, 15, 15)',
          [projectA.id, ids.slice(0, 50)],
        )
      ).rows.map((row) => row['QUERY PLAN']);
      await client.query('ROLLBACK');
      const buffers = plan.join('\n').match(/Buffers: shared hit=(\d+)/);
      hits.push(Number(buffers?.[1] ?? 0));
    }
  } finally {
    await client.end();
  }
  const early = Math.max(...hits.slice(1, 4));
  const late = Math.max(...hits.slice(5));
  // The quadratic generic plan read ~100x the buffers (299k against ~3k).
  assert.ok(early > 0, JSON.stringify(hits));
  assert.ok(late <= early * 3, 'buffer hits per call: ' + JSON.stringify(hits));
});

test('P19: auth_sign_in_busy distinguishes same-account sign-in contention from provider retry_backoff and separates backoff vs queueing since/waitedMs', async () => {
  await resetRuntimeState();
  const freeSlots = { platformSlots: 10, projectSlots: 10, controlSlots: 10 };

  // (a1) Same-account sign-in contention on shared_state profile:
  // Run was created/updated 50 minutes ago, but contentionSince started 2 minutes ago.
  const contentionRunId = await insertSeededRun({
    phase: 'explore',
    authProfileId: sharedAuthA.id,
    authProfileVersion: sharedAuthA.version,
    createdOffsetSec: -3000,
    updatedOffsetSec: -3000,
  });
  const contentionSince2m = await pgClockText(-120);
  const contentionJobId = await insertSeededJob({
    runId: contentionRunId,
    role: 'explorer',
    status: 'queued',
    summary: 'explore',
    availableOffsetSec: 15,
    fencingToken: 1,
    result: {
      signInRetry: {
        lastCode: 'RATE_LIMITED',
        contentionSince: contentionSince2m,
        providerRetries: 0,
      },
    },
  });
  await insertReleasedLease({
    taskId: contentionJobId,
    fencingToken: 1,
    releasedOffsetSec: -2,
  });

  // (a2) Contention already past the 60-minute cumulative cap.
  const cappedRunId = await insertSeededRun({
    phase: 'explore',
    authProfileId: sharedAuthA.id,
    authProfileVersion: sharedAuthA.version,
    createdOffsetSec: -3000,
    updatedOffsetSec: -3000,
  });
  const cappedContentionSince = await pgClockText(-3660);
  await insertSeededJob({
    runId: cappedRunId,
    role: 'explorer',
    status: 'queued',
    summary: 'explore',
    availableOffsetSec: 15,
    fencingToken: 1,
    result: {
      signInRetry: {
        lastCode: 'RATE_LIMITED',
        contentionSince: cappedContentionSince,
        providerRetries: 0,
      },
    },
  });

  // (b1) Provider transient failure (SERVICE_UNAVAILABLE) carrying an older non-null contentionSince
  // (exact eff52eb7 / c7986860 production trap) plus an old interrupted job 40m ago.
  const providerWithOldContentionRunId = await insertSeededRun({
    phase: 'execute',
    authProfileId: sharedAuthA.id,
    authProfileVersion: sharedAuthA.version,
    createdOffsetSec: -3000,
    updatedOffsetSec: -3000,
  });
  await insertSeededJob({
    runId: providerWithOldContentionRunId,
    role: 'explorer',
    status: 'interrupted',
    summary: 'explore',
    availableOffsetSec: -2500,
    finishedOffsetSec: -2400,
  });
  const providerCase1 = await insertSeededCase({
    runId: providerWithOldContentionRunId,
  });
  const providerJob1 = await insertSeededJob({
    runId: providerWithOldContentionRunId,
    caseId: providerCase1,
    role: 'executor',
    status: 'queued',
    summary: 'execute',
    availableOffsetSec: 15,
    fencingToken: 2,
    result: {
      signInRetry: {
        lastCode: 'SERVICE_UNAVAILABLE',
        contentionSince: await pgClockText(-480),
        providerRetries: 1,
      },
    },
  });
  await insertReleasedLease({
    taskId: providerJob1,
    fencingToken: 2,
    releasedOffsetSec: -5,
  });

  // (b2) Provider transient failure (MODEL_TIMEOUT) without a task_leases row ->
  // falls back to available_at - delaySeconds (providerRetries=2 -> 60s, available=+45s -> waited ~15s).
  const providerFallbackRunId = await insertSeededRun({
    phase: 'execute',
    authProfileId: sharedAuthA.id,
    authProfileVersion: sharedAuthA.version,
    createdOffsetSec: -3000,
    updatedOffsetSec: -3000,
  });
  const providerCase2 = await insertSeededCase({
    runId: providerFallbackRunId,
  });
  await insertSeededJob({
    runId: providerFallbackRunId,
    caseId: providerCase2,
    role: 'executor',
    status: 'queued',
    summary: 'execute',
    availableOffsetSec: 45,
    fencingToken: 0,
    result: {
      signInRetry: {
        lastCode: 'MODEL_TIMEOUT',
        contentionSince: null,
        providerRetries: 2,
      },
    },
  });

  // (b3) Model-side RATE_LIMITED AFTER allocating auth_execution_sessions for the same fencing_token
  // (even with historical contentionSince preserved): MUST classify as retry_backoff, NOT auth_sign_in_busy.
  const modelRateLimitedRunId = await insertSeededRun({
    phase: 'execute',
    authProfileId: sharedAuthA.id,
    authProfileVersion: sharedAuthA.version,
    createdOffsetSec: -3000,
    updatedOffsetSec: -3000,
  });
  const modelRateCase = await insertSeededCase({
    runId: modelRateLimitedRunId,
  });
  const modelRateJobId = await insertSeededJob({
    runId: modelRateLimitedRunId,
    caseId: modelRateCase,
    role: 'executor',
    status: 'queued',
    summary: 'execute',
    availableOffsetSec: 12,
    fencingToken: 3,
    result: {
      signInRetry: {
        lastCode: 'RATE_LIMITED',
        contentionSince: await pgClockText(-360),
        providerRetries: 1,
      },
    },
  });
  await insertReleasedLease({
    taskId: modelRateJobId,
    fencingToken: 3,
    releasedOffsetSec: -8,
  });
  await insertEndedAuthSession({
    runId: modelRateLimitedRunId,
    taskId: modelRateJobId,
    fencingToken: 3,
    authProfile: sharedAuthA,
  });

  // (b4) The deployed 055 function predates source='provider': a model-side
  // RATE_LIMITED without a current auth session looks like contention in SQL,
  // but readRunWaitingMap must preserve its provider backoff classification.
  const providerRateNoSessionRunId = await insertSeededRun({
    phase: 'execute',
    authProfileId: sharedAuthA.id,
    authProfileVersion: sharedAuthA.version,
    createdOffsetSec: -3000,
    updatedOffsetSec: -3000,
  });
  const providerRateNoSessionCase = await insertSeededCase({
    runId: providerRateNoSessionRunId,
  });
  const providerRateNoSessionJobId = await insertSeededJob({
    runId: providerRateNoSessionRunId,
    caseId: providerRateNoSessionCase,
    role: 'executor',
    status: 'queued',
    summary: 'execute',
    availableOffsetSec: 30,
    fencingToken: 4,
    result: {
      signInRetry: {
        lastCode: 'RATE_LIMITED',
        contentionSince: null,
        providerRetries: 1,
        source: 'provider',
      },
    },
  });
  await insertReleasedLease({
    taskId: providerRateNoSessionJobId,
    fencingToken: 4,
    releasedOffsetSec: -5,
  });

  // (c1) controlRetry (coordinator/plan) with delaySeconds=60, available=+50s (waited ~10s)
  // despite an old interrupted job 40 minutes ago and run created 50 minutes ago.
  const controlRetryRunId = await insertSeededRun({
    phase: 'plan',
    createdOffsetSec: -3000,
    updatedOffsetSec: -3000,
  });
  const oldInterruptedId = await insertSeededJob({
    runId: controlRetryRunId,
    role: 'coordinator',
    status: 'interrupted',
    summary: 'plan',
    availableOffsetSec: -2500,
    finishedOffsetSec: -2400,
  });
  await insertSeededJob({
    runId: controlRetryRunId,
    role: 'coordinator',
    status: 'queued',
    summary: 'plan',
    availableOffsetSec: 50,
    fencingToken: 0,
    result: {
      stage: 'plan',
      controlRetry: {
        failedTaskId: oldInterruptedId,
        failedAttempt: 2,
        retryAttempt: 3,
        maxAttempts: 4,
        reasonCode: 'SERVICE_UNAVAILABLE',
        delaySeconds: 60,
      },
    },
  });

  // (c2) Expired signInRetry contention (available_at in the past: -90s):
  // must NOT report auth_sign_in_busy.
  const expiredContentionRunId = await insertSeededRun({
    phase: 'explore',
    authProfileId: sharedAuthA.id,
    authProfileVersion: sharedAuthA.version,
    createdOffsetSec: -3000,
    updatedOffsetSec: -3000,
  });
  const expiredContentionJobId = await insertSeededJob({
    runId: expiredContentionRunId,
    role: 'explorer',
    status: 'queued',
    summary: 'explore',
    availableOffsetSec: -90,
    fencingToken: 1,
    result: {
      signInRetry: {
        lastCode: 'RATE_LIMITED',
        contentionSince: await pgClockText(-180),
        providerRetries: 0,
      },
    },
  });

  // (c3a) Mixed future jobs: contention (+15s) wakes before backoff (+50s) -> auth_sign_in_busy wins
  const mixedContentionWinsRunId = await insertSeededRun({
    phase: 'execute',
    authProfileId: sharedAuthA.id,
    authProfileVersion: sharedAuthA.version,
    createdOffsetSec: -3000,
    updatedOffsetSec: -3000,
  });
  await insertSeededJob({
    runId: mixedContentionWinsRunId,
    role: 'explorer',
    status: 'queued',
    summary: 'explore',
    availableOffsetSec: 15,
    fencingToken: 1,
    result: {
      signInRetry: {
        lastCode: 'RATE_LIMITED',
        contentionSince: await pgClockText(-100),
        providerRetries: 0,
      },
    },
  });
  await insertSeededJob({
    runId: mixedContentionWinsRunId,
    role: 'coordinator',
    status: 'queued',
    summary: 'plan',
    availableOffsetSec: 50,
    fencingToken: 0,
    result: {
      stage: 'plan',
      controlRetry: {
        failedTaskId: randomUUID(),
        failedAttempt: 2,
        retryAttempt: 3,
        maxAttempts: 4,
        reasonCode: 'MODEL_TIMEOUT',
        delaySeconds: 60,
      },
    },
  });

  // (c3b) Mixed future jobs: backoff (+10s, delay=20s -> waited ~10s) wakes before contention (+25s) -> retry_backoff wins
  const mixedBackoffWinsRunId = await insertSeededRun({
    phase: 'execute',
    authProfileId: sharedAuthA.id,
    authProfileVersion: sharedAuthA.version,
    createdOffsetSec: -3000,
    updatedOffsetSec: -3000,
  });
  await insertSeededJob({
    runId: mixedBackoffWinsRunId,
    role: 'explorer',
    status: 'queued',
    summary: 'explore',
    availableOffsetSec: 25,
    fencingToken: 1,
    result: {
      signInRetry: {
        lastCode: 'RATE_LIMITED',
        contentionSince: await pgClockText(-100),
        providerRetries: 0,
      },
    },
  });
  await insertSeededJob({
    runId: mixedBackoffWinsRunId,
    role: 'coordinator',
    status: 'queued',
    summary: 'plan',
    availableOffsetSec: 10,
    fencingToken: 0,
    result: {
      stage: 'plan',
      controlRetry: {
        failedTaskId: randomUUID(),
        failedAttempt: 1,
        retryAttempt: 2,
        maxAttempts: 4,
        reasonCode: 'MODEL_TIMEOUT',
        delaySeconds: 20,
      },
    },
  });

  // (c3c) Contention job with a running sibling -> waiting is null
  const runningSiblingRunId = await insertSeededRun({
    phase: 'execute',
    authProfileId: sharedAuthA.id,
    authProfileVersion: sharedAuthA.version,
  });
  await insertSeededJob({
    runId: runningSiblingRunId,
    role: 'explorer',
    status: 'queued',
    summary: 'explore',
    availableOffsetSec: 15,
    fencingToken: 1,
    result: {
      signInRetry: {
        lastCode: 'RATE_LIMITED',
        contentionSince: await pgClockText(-60),
        providerRetries: 0,
      },
    },
  });
  await insertSeededJob({
    runId: runningSiblingRunId,
    role: 'executor',
    status: 'running',
    summary: 'execute',
  });

  // (d) Unreadable contentionSince (impossible date, garbage): the account is
  // still busy, its start is unknown for that run only, and the batch call
  // for the whole page does not fail.
  const badDateRunIds = [];
  for (const contentionSince of ['2026-02-30 08:00:00+00', 'not-a-date']) {
    const runId = await insertSeededRun({
      phase: 'explore',
      authProfileId: sharedAuthA.id,
      authProfileVersion: sharedAuthA.version,
      createdOffsetSec: -3000,
      updatedOffsetSec: -3000,
    });
    await insertSeededJob({
      runId,
      role: 'explorer',
      status: 'queued',
      summary: 'explore',
      availableOffsetSec: 15,
      fencingToken: 1,
      result: {
        signInRetry: {
          lastCode: 'RATE_LIMITED',
          contentionSince,
          providerRetries: 0,
        },
      },
    });
    badDateRunIds.push(runId);
  }

  const allRunIds = [
    ...badDateRunIds,
    contentionRunId,
    cappedRunId,
    providerWithOldContentionRunId,
    providerFallbackRunId,
    modelRateLimitedRunId,
    providerRateNoSessionRunId,
    controlRetryRunId,
    expiredContentionRunId,
    mixedContentionWinsRunId,
    mixedBackoffWinsRunId,
    runningSiblingRunId,
  ];

  // Raw SQL subreason + viewer RLS check
  const rawRows = await db.actor(asActor(viewerUser), (client) =>
    client.query(
      'SELECT run_id, reason, subreason, since, waited_ms, cooldown_until, available_at, max_wait_ms, deadline_at FROM run_waiting($1::uuid, $2::uuid[], 10, 10, 10)',
      [projectA.id, allRunIds],
    ),
  );
  const rawByRun = new Map(rawRows.rows.map((row) => [row.run_id, row]));
  assert.equal(rawByRun.get(contentionRunId)?.reason, 'auth_sign_in_busy');
  assert.equal(rawByRun.get(contentionRunId)?.subreason, 'sign_in_contention');
  assert.equal(
    rawByRun.get(providerWithOldContentionRunId)?.reason,
    'retry_backoff',
  );
  assert.equal(
    rawByRun.get(providerWithOldContentionRunId)?.subreason,
    'transient_retry',
  );
  assert.equal(rawByRun.get(modelRateLimitedRunId)?.reason, 'retry_backoff');
  assert.equal(
    rawByRun.get(providerRateNoSessionRunId)?.reason,
    'auth_sign_in_busy',
  );
  const sourceRows = await db.actor(asActor(viewerUser), (client) =>
    client.query(
      'SELECT * FROM public.run_waiting_sign_in_sources($1::uuid,$2::uuid[])',
      [projectA.id, [providerRateNoSessionRunId]],
    ),
  );
  assert.equal(sourceRows.rows.length, 1);
  assert.equal(sourceRows.rows[0]?.has_contention, false);
  assert.equal(sourceRows.rows[0]?.has_provider, true);
  assert.ok(sourceRows.rows[0]?.provider_since);
  assert.ok(sourceRows.rows[0]?.provider_available_at);
  for (const runId of badDateRunIds) {
    const row = rawByRun.get(runId);
    assert.equal(row?.reason, 'auth_sign_in_busy');
    assert.equal(row?.since, null);
    assert.equal(row?.deadline_at, null);
    assert.equal(Number(row?.waited_ms), 0);
    assert.ok(row?.available_at);
  }

  // Batch DTO projection as localqa_app viewer
  const map = await db.actor(asActor(viewerUser), (client) =>
    readRunWaitingMap(client, projectA.id, allRunIds, freeSlots),
  );

  // Assert (a1)
  const wContention = map.get(contentionRunId)?.waiting;
  assert.equal(wContention?.reason, 'auth_sign_in_busy');
  assert.equal(wContention?.maxWaitMs, RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS);
  assert.equal(wContention?.cooldownUntil, null);
  assert.ok(wContention?.since, 'contention since must be set');
  assert.ok(wContention?.availableAt, 'contention availableAt must be set');
  assert.equal(
    wContention?.deadlineAt,
    new Date(
      Date.parse(wContention?.since ?? '') + RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
    ).toISOString(),
  );
  assert.ok(
    wContention.waitedMs >= 105_000 && wContention.waitedMs <= 140_000,
    `expected ~2m contention wait, got ${wContention.waitedMs}ms`,
  );
  assert.equal(wContention.summary, '同一账号正被其他任务使用');
  assert.match(
    wContention.detail,
    /正在登录，或独占运行占用.*登录空闲后按队列顺序继续（已累计等待/u,
  );

  // Assert (d)
  for (const runId of badDateRunIds) {
    const w = map.get(runId)?.waiting;
    assert.equal(w?.reason, 'auth_sign_in_busy');
    assert.equal(w?.since, null);
    assert.equal(w?.deadlineAt, null);
    assert.equal(w?.maxWaitMs, RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS);
    assert.equal(w?.waitedMs, 0);
    assert.match(w?.detail ?? '', /排队期间不占用执行租约或活跃预算/u);
    assert.doesNotMatch(w?.detail ?? '', /已累计等待/);
  }

  // Assert (a2)
  const wCapped = map.get(cappedRunId)?.waiting;
  assert.equal(wCapped?.reason, 'auth_sign_in_busy');
  assert.ok(wCapped?.waitedMs > RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS);
  assert.equal(wCapped?.maxWaitMs, RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS);
  assert.equal(
    wCapped?.deadlineAt,
    new Date(
      Date.parse(wCapped?.since ?? '') + RUN_AUTH_SIGN_IN_BUSY_MAX_WAIT_MS,
    ).toISOString(),
  );

  // Assert (b1)
  const wProvider1 = map.get(providerWithOldContentionRunId)?.waiting;
  assert.equal(wProvider1?.reason, 'retry_backoff');
  assert.equal(wProvider1?.maxWaitMs, null);
  assert.equal(wProvider1?.deadlineAt, null);
  assert.ok(
    wProvider1.waitedMs >= 1_000 && wProvider1.waitedMs <= 20_000,
    `expected ~5s backoff wait from lease release, got ${wProvider1.waitedMs}ms`,
  );
  assert.match(wProvider1.detail, /本次退避已等/);

  // Assert (b2)
  const wProvider2 = map.get(providerFallbackRunId)?.waiting;
  assert.equal(wProvider2?.reason, 'retry_backoff');
  assert.equal(wProvider2?.maxWaitMs, null);
  assert.equal(wProvider2?.deadlineAt, null);
  assert.ok(
    wProvider2.waitedMs >= 5_000 && wProvider2.waitedMs <= 30_000,
    `expected ~15s backoff wait from available_at - 60s, got ${wProvider2.waitedMs}ms`,
  );

  // Assert (b3)
  const wModel429 = map.get(modelRateLimitedRunId)?.waiting;
  assert.equal(wModel429?.reason, 'retry_backoff');
  assert.equal(wModel429?.maxWaitMs, null);
  assert.equal(wModel429?.deadlineAt, null);
  assert.ok(
    wModel429.waitedMs >= 3_000 && wModel429.waitedMs <= 25_000,
    `expected ~8s backoff wait for model-side 429, got ${wModel429.waitedMs}ms`,
  );

  const wProviderRateNoSession = map.get(providerRateNoSessionRunId)?.waiting;
  assert.equal(wProviderRateNoSession?.reason, 'retry_backoff');
  assert.equal(wProviderRateNoSession?.maxWaitMs, null);
  assert.equal(wProviderRateNoSession?.deadlineAt, null);
  assert.ok(
    wProviderRateNoSession.waitedMs >= 2_000 &&
      wProviderRateNoSession.waitedMs <= 20_000,
    `expected ~5s provider wait without an auth session, got ${wProviderRateNoSession.waitedMs}ms`,
  );

  // Assert (c1)
  const wControl = map.get(controlRetryRunId)?.waiting;
  assert.equal(wControl?.reason, 'retry_backoff');
  assert.ok(
    wControl.waitedMs >= 3_000 && wControl.waitedMs <= 25_000,
    `expected ~10s controlRetry wait, got ${wControl.waitedMs}ms`,
  );

  // Assert (c2) expired contention: free slots -> null (claimable)
  assert.equal(map.get(expiredContentionRunId)?.waiting, null);
  const claimedExpired = await claimCandidate(projectA.id, freeSlots);
  assert.equal(claimedExpired?.id, expiredContentionJobId);

  // Assert (c3a/b/c)
  assert.equal(
    map.get(mixedContentionWinsRunId)?.waiting?.reason,
    'auth_sign_in_busy',
  );
  const wMixedBackoff = map.get(mixedBackoffWinsRunId)?.waiting;
  assert.equal(wMixedBackoff?.reason, 'retry_backoff');
  assert.ok(
    wMixedBackoff.waitedMs >= 3_000 && wMixedBackoff.waitedMs <= 25_000,
    `expected ~10s backoff wait, got ${wMixedBackoff.waitedMs}ms`,
  );
  assert.equal(map.get(runningSiblingRunId)?.waiting, null);

  // Outsider RLS check
  const outsiderMap = await db.actor(asActor(outsiderUser), (client) =>
    readRunWaitingMap(client, projectA.id, allRunIds, freeSlots),
  );
  assert.equal(outsiderMap.size, 0);

  // (c2b + c4) Queueing reasons measure from task available_at (~120s / ~90s),
  // NOT from 50-minute-old runs.created_at / updated_at!
  await resetRuntimeState();
  await fillProjectBSlots('executor', 'execute');
  await fillProjectBSlots('coordinator', 'plan');

  // Expired signInRetry job under saturated browser slots -> browser_slots_full with ~90s queue wait
  const expiredQueuedRunId = await insertSeededRun({
    phase: 'explore',
    authProfileId: sharedAuthA.id,
    authProfileVersion: sharedAuthA.version,
    createdOffsetSec: -3000,
    updatedOffsetSec: -3000,
  });
  await insertSeededJob({
    runId: expiredQueuedRunId,
    role: 'explorer',
    status: 'queued',
    summary: 'explore',
    availableOffsetSec: -90,
    fencingToken: 1,
    result: {
      signInRetry: {
        lastCode: 'RATE_LIMITED',
        contentionSince: await pgClockText(-180),
        providerRetries: 0,
      },
    },
  });

  // Control slots full on 50m-old run with ready job available 120s ago
  const queuedControlRunId = await insertSeededRun({
    phase: 'plan',
    createdOffsetSec: -3000,
    updatedOffsetSec: -3000,
  });
  await insertSeededJob({
    runId: queuedControlRunId,
    role: 'coordinator',
    status: 'queued',
    summary: 'plan',
    availableOffsetSec: -120,
  });

  const queueMap = await db.actor(asActor(viewerUser), (client) =>
    readRunWaitingMap(
      client,
      projectA.id,
      [expiredQueuedRunId, queuedControlRunId],
      { platformSlots: 2, projectSlots: 2, controlSlots: 2 },
    ),
  );
  const wExpiredBrowser = queueMap.get(expiredQueuedRunId)?.waiting;
  assert.equal(wExpiredBrowser?.reason, 'browser_slots_full');
  assert.ok(
    wExpiredBrowser.waitedMs >= 75_000 && wExpiredBrowser.waitedMs <= 115_000,
    `expected ~90s queueing wait from available_at, got ${wExpiredBrowser.waitedMs}ms`,
  );
  const wQueuedControl = queueMap.get(queuedControlRunId)?.waiting;
  assert.equal(wQueuedControl?.reason, 'control_slots_full');
  assert.ok(
    wQueuedControl.waitedMs >= 105_000 && wQueuedControl.waitedMs <= 145_000,
    `expected ~120s control queueing wait from available_at, got ${wQueuedControl.waitedMs}ms`,
  );

  // Project-slots concurrency_reservation and exclusive_run also measure from available_at (~120s)
  await resetRuntimeState();
  const holderRunId = await insertSeededRun({
    phase: 'execute',
    authProfileId: exclusiveAuthA.id,
    authProfileVersion: exclusiveAuthA.version,
  });
  const holderCaseId = await insertSeededCase({ runId: holderRunId });
  await insertSeededJob({
    runId: holderRunId,
    caseId: holderCaseId,
    role: 'executor',
    status: 'running',
    summary: 'execute',
    reserveConcurrency: true,
  });

  const projectSlotRunId = await insertSeededRun({
    phase: 'execute',
    createdOffsetSec: -3000,
    updatedOffsetSec: -3000,
  });
  const projectSlotCaseId = await insertSeededCase({
    runId: projectSlotRunId,
    requiresLogin: false,
  });
  await insertSeededJob({
    runId: projectSlotRunId,
    caseId: projectSlotCaseId,
    role: 'executor',
    status: 'queued',
    summary: 'execute',
    availableOffsetSec: -120,
  });

  const exclusiveQueueRunId = await insertSeededRun({
    phase: 'execute',
    authProfileId: exclusiveAuthA.id,
    authProfileVersion: exclusiveAuthA.version,
    createdOffsetSec: -3000,
    updatedOffsetSec: -3000,
  });
  const exclusiveCaseId = await insertSeededCase({
    runId: exclusiveQueueRunId,
  });
  await insertSeededJob({
    runId: exclusiveQueueRunId,
    caseId: exclusiveCaseId,
    role: 'executor',
    status: 'queued',
    summary: 'execute',
    availableOffsetSec: -120,
  });

  const projQuotaMap = await db.actor(asActor(viewerUser), (client) =>
    readRunWaitingMap(client, projectA.id, [projectSlotRunId], {
      platformSlots: 10,
      projectSlots: 1,
      controlSlots: 10,
    }),
  );
  const wProjQuota = projQuotaMap.get(projectSlotRunId)?.waiting;
  assert.equal(wProjQuota?.reason, 'concurrency_reservation');
  assert.ok(
    wProjQuota.waitedMs >= 105_000 && wProjQuota.waitedMs <= 145_000,
    `expected ~120s project_slots wait, got ${wProjQuota.waitedMs}ms`,
  );

  const exclMap = await db.actor(asActor(viewerUser), (client) =>
    readRunWaitingMap(client, projectA.id, [exclusiveQueueRunId], freeSlots),
  );
  const wExcl = exclMap.get(exclusiveQueueRunId)?.waiting;
  assert.equal(wExcl?.reason, 'exclusive_run');
  assert.ok(
    wExcl.waitedMs >= 105_000 && wExcl.waitedMs <= 145_000,
    `expected ~120s exclusive_run wait, got ${wExcl.waitedMs}ms`,
  );
});

test('P19: 055_run_waiting_sign_in_busy.sql applies cleanly after 001-053, is idempotent, and preserves localqa_app privileges and signature', async () => {
  const applied = (
    await root.query('SELECT name FROM storage_migrations ORDER BY name')
  ).rows.map((row) => row.name);
  assert.ok(applied.includes('051_run_waiting.sql'));
  assert.ok(applied.includes('053_project_claim_probe_index.sql'));
  assert.ok(applied.includes('055_run_waiting_sign_in_busy.sql'));
  assert.ok(applied.includes('063_run_waiting_sign_in_sources.sql'));

  // Re-applying 055 directly is idempotent
  const sql055 = readFileSync(
    new URL('055_run_waiting_sign_in_busy.sql', MIGRATIONS),
    'utf8',
  );
  await root.query(sql055);

  const fnMeta = (
    await root.query(
      `SELECT
         pg_get_function_identity_arguments(p.oid) AS args,
         p.prosecdef,
         p.provolatile,
         p.proconfig,
         has_function_privilege('localqa_app', p.oid, 'EXECUTE') AS app_exec,
         has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'run_waiting'`,
    )
  ).rows;
  assert.equal(fnMeta.length, 1);
  assert.equal(
    fnMeta[0].args,
    'pid uuid, rids uuid[], platform_slots integer, project_slots integer, control_slots integer',
  );
  assert.equal(fnMeta[0].prosecdef, true);
  assert.equal(fnMeta[0].provolatile, 's');
  assert.ok(fnMeta[0].proconfig.includes('plan_cache_mode=force_custom_plan'));
  assert.ok(fnMeta[0].proconfig.includes('search_path=pg_catalog, public'));
  assert.equal(fnMeta[0].app_exec, true);
  assert.equal(fnMeta[0].pub_exec, false);
});
