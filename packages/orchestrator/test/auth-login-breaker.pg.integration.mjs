// 052 credential breaker, per-account sign-in serialization and the bounded
// sign-in retry against a disposable PostgreSQL 18 only (scripts/test-pg.mjs).
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import {
  AccountsRepository,
  ConfigurationRepository,
  Database,
  ModelRepository,
  ProjectRepository,
  SecretVault,
  migrate,
  runDTO,
} from '@localqa/storage';
import {
  AUTH_PROFILE_BREAKER_MESSAGE,
  Coordinator,
  KNOWN_GOOD_SIGN_IN_CONCURRENCY,
  SIGN_IN_CONTENTION_RETRY_SECONDS,
  SIGN_IN_RETRY_DELAYS_SECONDS,
  deferTaskForModelOutage,
  deferTaskForSignInRetry,
} from '../dist/index.js';

const pg = createRequire(
  new URL('../../storage/package.json', import.meta.url),
)('pg');

const connection = process.env.LOCALQA_TEST_DATABASE_URL;
if (!connection) throw new Error('LOCALQA_TEST_DATABASE_URL is required');

const ORIGIN = 'https://fixture.breaker.test';
const example = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/report.sample.json', import.meta.url),
    'utf8',
  ),
).run.effectiveConfig;
const EMPTY_USED = {
  activeSeconds: 0,
  actions: 0,
  modelCalls: 0,
  reproductions: 0,
  totalTokens: 0,
};
const randomPass = () => 'Aa1-' + randomBytes(12).toString('hex');

let db, root, configs, admin, owner, project, model, env, profile, coordinator;
const asActor = (user) => ({ userId: user.id });
const scope = (workerId = 'brk-worker') => ({
  projectId: project.id,
  workerId,
});
const proofOf = (lease) => ({
  taskId: lease.task.id,
  fencingToken: lease.fencingToken,
  leaseToken: lease.leaseToken,
  contextVersion: lease.contextVersion,
});

async function seedRun({ jobs = 1 } = {}) {
  const runId = randomUUID();
  const bindings = Object.fromEntries(
    ['coordinator', 'explorer', 'executor', 'assertion', 'reproducer'].map(
      (role) => [role, { profileId: model.id, version: model.version }],
    ),
  );
  const effective = {
    ...example,
    allowedOrigins: [ORIGIN],
    environmentVersion: 1,
    authProfileVersion: profile.version,
    models: bindings,
    knowledgeVersionIds: [],
    budget: { ...example.budget, concurrency: 8, maxActiveSeconds: 3600 },
  };
  await root.query(
    `INSERT INTO runs (
       id, project_id, creator_id, display_url, status, phase, completion,
       termination_reason, context_version, version, effective_config,
       budget_used, execution_mode, environment_id, environment_version,
       auth_profile_id, auth_profile_version
     ) VALUES ($1,$2,$3,$4,'running','execute','none',NULL,1,1,$5,$6,'smoke',$7,1,$8,$9)`,
    [
      runId,
      project.id,
      owner.id,
      ORIGIN + '/',
      effective,
      EMPTY_USED,
      env.id,
      profile.id,
      profile.version,
    ],
  );
  await root.query(
    'INSERT INTO run_budgets(project_id, run_id, limits, used) VALUES ($1,$2,$3,$4)',
    [project.id, runId, effective.budget, EMPTY_USED],
  );
  for (const role of Object.keys(bindings))
    await root.query(
      'INSERT INTO run_model_bindings(project_id, run_id, role, profile_id, version) VALUES ($1,$2,$3,$4,$5)',
      [project.id, runId, role, model.id, model.version],
    );
  await root.query(
    'INSERT INTO run_sessions(project_id, run_id, document) VALUES ($1,$2,$3)',
    [
      project.id,
      runId,
      {
        objective: '登录后检查受保护页面',
        round: 1,
        status: 'reviewing',
        plan: '',
        caseIds: [],
        exploredUrls: [],
        coverageGaps: [],
        summary: '',
        history: [],
      },
    ],
  );
  const taskIds = [];
  for (let i = 0; i < jobs; i += 1) {
    const caseId = randomUUID();
    await root.query(
      'INSERT INTO run_cases(id, project_id, run_id, document, criteria_hash) VALUES ($1,$2,$3,$4,$5)',
      [
        caseId,
        project.id,
        runId,
        {
          id: caseId,
          runId,
          projectId: project.id,
          version: 1,
          title: '登录冒烟用例',
          summary: '检查受保护页面',
          preconditions: [],
          outline: ['Navigate ' + ORIGIN + '/'],
          criteria: [
            {
              id: 'main.visible',
              kind: 'element_visible',
              description: '主内容可见',
              sourceKind: 'generic_smoke',
              sourceRef: 'brk:main',
              locator: { by: 'role', value: 'main' },
            },
          ],
          requiresLogin: true,
        },
        'b'.repeat(64),
      ],
    );
    const taskId = randomUUID();
    taskIds.push(taskId);
    await root.query(
      `INSERT INTO jobs (id,project_id,run_id,case_id,unique_key,role,status,attempt,document,available_at)
       VALUES ($1,$2,$3,$4,$5,'executor','queued',1,$6,clock_timestamp()-interval '1 second')`,
      [
        taskId,
        project.id,
        runId,
        caseId,
        'brk:' + runId + ':v1:' + i,
        {
          id: taskId,
          runId,
          role: 'executor',
          caseId,
          status: 'queued',
          attempt: 1,
          summary: 'execute',
          elapsedSeconds: 0,
        },
      ],
    );
  }
  return { runId, taskIds };
}

/** Claims every ready job (one worker id per claim); returns leases by task. */
async function claimAll(count) {
  const leases = new Map();
  for (let i = 0; i < count * 4 && leases.size < count; i += 1) {
    const lease = await coordinator.claim(scope('brk-worker-' + i), 45);
    if (!lease) {
      await sleep(50);
      continue;
    }
    // Coordinator.work() freezes the task-local browser context on first use.
    await root.query(
      "UPDATE jobs SET result=COALESCE(result,'{}'::jsonb)||jsonb_build_object('authContextId',$2::text) WHERE id=$1",
      [lease.task.id, randomUUID()],
    );
    leases.set(lease.task.id, { lease, scope: scope('brk-worker-' + i) });
  }
  assert.equal(leases.size, count, 'every seeded job is claimed');
  return leases;
}

const allocate = ({ lease, scope: s }) =>
  coordinator.allocateAuthSession(s, proofOf(lease));
const heldLocks = async () =>
  (
    await root.query(
      "SELECT auth_session_id, run_id FROM auth_profile_run_locks WHERE project_id=$1 AND auth_profile_id=$2 AND status='held'",
      [project.id, profile.id],
    )
  ).rows;

async function reset() {
  // A breaker left by an earlier scenario is cleared the supported way: a
  // profile update creates a new version.
  const open = await root.query(
    'SELECT 1 FROM auth_profile_login_breakers WHERE project_id=$1 AND auth_profile_id=$2 AND auth_profile_version=$3',
    [project.id, profile.id, profile.version],
  );
  if (open.rows.length)
    profile = await configs.updateAuthProfile(
      asActor(owner),
      project.id,
      profile.id,
      {
        expectedVersion: profile.version,
        name: 'Breaker Shared Login v' + (profile.version + 1),
      },
    );
  await root.query(
    "UPDATE jobs SET status='cancelled',lease_until=NULL,worker_id=NULL WHERE project_id=$1 AND status IN ('queued','running','waiting')",
    [project.id],
  );
  await root.query(
    "UPDATE auth_execution_sessions SET status='ended',ended_at=clock_timestamp(),end_reason='interrupted' WHERE project_id=$1 AND status IN ('allocated','active')",
    [project.id],
  );
  await root.query(
    "UPDATE auth_profile_run_locks SET status='released',released_at=clock_timestamp(),release_reason='test_reset' WHERE project_id=$1 AND status='held'",
    [project.id],
  );
  await root.query(
    "UPDATE runs SET status='cancelled',version=version+1 WHERE project_id=$1 AND status='running'",
    [project.id],
  );
}

before(async () => {
  await migrate(connection);
  root = new pg.Pool({ connectionString: connection, max: 4 });
  const vault = new SecretVault(1, new Map([[1, randomBytes(32)]]));
  db = new Database(connection);
  const accounts = new AccountsRepository(db);
  const projects = new ProjectRepository(db);
  const models = new ModelRepository(db, vault);
  configs = new ConfigurationRepository(db, vault);
  const boot = await accounts.bootstrap({
    email: 'admin@breaker.test',
    displayName: 'Breaker Admin',
    password: randomPass(),
  });
  admin = { userId: boot.id };
  owner = await accounts.create(admin, {
    email: 'owner@breaker.test',
    displayName: 'Breaker Owner',
    password: randomPass(),
  });
  project = await projects.create(admin, { name: 'Breaker Project' });
  await projects.replaceMembers(admin, project.id, {
    expectedVersion: project.version,
    members: [{ userId: owner.id, role: 'owner' }],
  });
  model = await models.create(admin, {
    name: 'breaker-model',
    endpoint: 'https://model.breaker.test/v1',
    configuredModelId: 'breaker-chat',
    adapter: 'openai_compatible',
    dataBoundary: 'internal',
    apiKey: 'sk-' + randomBytes(16).toString('hex'),
  });
  model =
    (await models.recordProbe(admin, model.id, model.version, {
      status: 'ready',
      capabilities: {
        structuredOutput: true,
        nativeTools: true,
        imageInput: false,
      },
    })) ?? model;
  await models.grant(admin, project.id, model.id);
  env = await configs.createEnvironment(asActor(owner), project.id, {
    name: 'Breaker Env',
    baseUrl: ORIGIN + '/',
    allowedOrigins: [ORIGIN],
    excludedPaths: [],
    tlsPolicy: 'strict',
    defaultAuthProfileId: null,
  });
  profile = await configs.createAuthProfile(asActor(owner), project.id, {
    environmentId: env.id,
    name: 'Breaker Shared Login',
    mode: 'agent',
    sharingPolicy: 'shared_state',
    allowedOrigins: [ORIGIN],
    agentConfig: {
      loginUrl: ORIGIN + '/login',
      instructions: '使用 USERNAME 与 PASSWORD 登录',
      variables: [
        { name: 'USERNAME', sensitive: false },
        { name: 'PASSWORD', sensitive: true },
      ],
    },
    secretInput: { USERNAME: 'qa_user', PASSWORD: randomPass() },
  });
  coordinator = new Coordinator({
    db,
    vault,
    serviceActor: admin,
    platformSlots: 16,
    projectSlots: 16,
  });
});

after(async () => {
  await root?.end();
  await db?.close();
});

test('052: forced RLS, admin-only read/insert through localqa_app, no update/delete, no worker/auth role access', async () => {
  const cls = (
    await root.query(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname='auth_profile_login_breakers'",
    )
  ).rows[0];
  assert.deepEqual(cls, { relrowsecurity: true, relforcerowsecurity: true });
  const privileges = (
    await root.query(
      `SELECT r.rolname, p.privilege,
         has_table_privilege(r.rolname, 'auth_profile_login_breakers', p.privilege) AS granted
       FROM (VALUES ('localqa_app'),('localqa_worker'),('localqa_auth')) r(rolname)
       CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE')) p(privilege)
       ORDER BY 1, 2`,
    )
  ).rows;
  const granted = privileges
    .filter((row) => row.granted)
    .map((row) => row.rolname + ':' + row.privilege);
  assert.deepEqual(granted, ['localqa_app:INSERT', 'localqa_app:SELECT']);

  const sourceSessionId = randomUUID();
  await root.query(
    "INSERT INTO auth_profile_login_breakers(project_id,auth_profile_id,auth_profile_version,reason_code,source_session_id) VALUES ($1,$2,$3,'invalid_credentials',$4)",
    [project.id, profile.id, profile.version, sourceSessionId],
  );
  // A project owner (not a platform admin) neither sees nor writes breakers.
  const ownerRows = await db.actor(asActor(owner), (client) =>
    client.query('SELECT * FROM auth_profile_login_breakers'),
  );
  assert.equal(ownerRows.rows.length, 0);
  await assert.rejects(
    db.actor(asActor(owner), (client) =>
      client.query(
        "INSERT INTO auth_profile_login_breakers(project_id,auth_profile_id,auth_profile_version,reason_code,source_session_id) VALUES ($1,$2,$3,'invalid_credentials',$4)",
        [project.id, profile.id, profile.version, randomUUID()],
      ),
    ),
  );
  // The service actor reads it; nobody can clear it in place.
  const adminRows = await db.actor(admin, (client) =>
    client.query(
      'SELECT reason_code, source_session_id FROM auth_profile_login_breakers WHERE auth_profile_id=$1',
      [profile.id],
    ),
  );
  assert.deepEqual(adminRows.rows, [
    { reason_code: 'invalid_credentials', source_session_id: sourceSessionId },
  ]);
  await assert.rejects(
    db.actor(admin, (client) =>
      client.query(
        'DELETE FROM auth_profile_login_breakers WHERE auth_profile_id=$1',
        [profile.id],
      ),
    ),
  );
  await assert.rejects(
    root.query(
      "INSERT INTO auth_profile_login_breakers(project_id,auth_profile_id,auth_profile_version,reason_code,source_session_id) VALUES ($1,$2,$3,'other',$4)",
      [project.id, profile.id, profile.version, randomUUID()],
    ),
    /check constraint/,
  );
  await root.query(
    'DELETE FROM auth_profile_login_breakers WHERE auth_profile_id=$1',
    [profile.id],
  );
});

let breakerVersion = null;

test('an executor can pass the login gate on its second lease despite an issued ordinary intent from lease one', async () => {
  await reset();
  const seeded = await seedRun();
  const first = await coordinator.claim(scope('second-lease-first'), 45);
  assert.equal(first?.task.id, seeded.taskIds[0]);
  assert.equal(first.fencingToken, 1);
  const authContextId = randomUUID();
  await root.query(
    "UPDATE jobs SET result=COALESCE(result,'{}'::jsonb)||jsonb_build_object('authContextId',$2::text) WHERE id=$1",
    [first.task.id, authContextId],
  );

  // Simulate an ordinary successful action from lease one. Legacy settlement
  // leaves execution_state='issued'; this intent is not part of any auth
  // session and must not poison the next login's integrity fingerprint.
  const reservationId = randomUUID();
  await root.query(
    `INSERT INTO budget_reservations(
       id,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,charged,status
     ) VALUES ($1,$2,$3,$4,$5,$6,'action',$7,$8,'settled')`,
    [
      reservationId,
      project.id,
      seeded.runId,
      first.task.id,
      randomUUID(),
      first.fencingToken,
      { actions: 1 },
      { actions: 1 },
    ],
  );
  const ordinaryIntentId = randomUUID();
  await root.query(
    `INSERT INTO action_intents(
       id,project_id,run_id,task_id,fencing_token,context_version,reservation_id,
       tool_call,outcome,result_hash
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'succeeded',$9)`,
    [
      ordinaryIntentId,
      project.id,
      seeded.runId,
      first.task.id,
      first.fencingToken,
      first.contextVersion,
      reservationId,
      { tool: 'click', args: { target: 'submit' } },
      'a'.repeat(64),
    ],
  );
  const legacyIntent = (
    await root.query(
      'SELECT auth_session_id,execution_state FROM action_intents WHERE id=$1',
      [ordinaryIntentId],
    )
  ).rows[0];
  assert.equal(legacyIntent.auth_session_id, null);
  assert.equal(legacyIntent.execution_state, 'issued');

  await root.query(
    'UPDATE task_leases SET released_at=clock_timestamp() WHERE task_id=$1 AND fencing_token=$2',
    [first.task.id, first.fencingToken],
  );
  await root.query(
    "UPDATE jobs SET status='queued',worker_id=NULL,lease_until=NULL,available_at=clock_timestamp() WHERE id=$1",
    [first.task.id],
  );
  await root.query(
    `INSERT INTO run_auth_scopes(
       project_id,run_id,auth_profile_id,auth_profile_version,context_version,status
     ) VALUES ($1,$2,$3,$4,1,'initializing')`,
    [project.id, seeded.runId, profile.id, profile.version],
  );
  const second = await coordinator.claim(scope('second-lease-login'), 45);
  assert.equal(second?.task.id, first.task.id);
  assert.equal(second.fencingToken, 2);
  const secondScope = scope('second-lease-login');
  const proof = proofOf(second);
  const session = await coordinator.allocateAuthSession(secondScope, proof);
  const { activationTicket } = await coordinator.issueAuthActivationTicket(
    secondScope,
    proof,
    session.sessionId,
  );
  await coordinator.activateAuthSession(
    secondScope,
    proof,
    session.sessionId,
    activationTicket,
  );
  const currentReservationId = randomUUID();
  await root.query(
    `INSERT INTO budget_reservations(
       id,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,charged,status
     ) VALUES ($1,$2,$3,$4,$5,$6,'action',$7,NULL,'reserved')`,
    [
      currentReservationId,
      project.id,
      seeded.runId,
      second.task.id,
      randomUUID(),
      second.fencingToken,
      { actions: 1 },
    ],
  );
  const currentIntentId = randomUUID();
  await root.query(
    `INSERT INTO action_intents(
       id,project_id,run_id,task_id,fencing_token,context_version,reservation_id,
       tool_call,auth_session_id,auth_epoch
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      currentIntentId,
      project.id,
      seeded.runId,
      second.task.id,
      second.fencingToken,
      second.contextVersion,
      currentReservationId,
      { action: 'navigate_auth' },
      session.sessionId,
      session.authEpoch,
    ],
  );

  const snapshotId = randomUUID();
  await coordinator.recordAuthObservation(
    secondScope,
    proof,
    session.sessionId,
    {
      snapshotId,
      pageId: randomUUID(),
      frameIds: ['main'],
      displayUrl: ORIGIN + '/',
      title: 'Dashboard',
      responseStatus: 200,
      capturedAt: new Date().toISOString(),
      stateVersion: 1,
      viewport: { width: 1280, height: 720 },
      nodes: [
        {
          nodeId: 'main',
          frameId: 'main',
          role: 'main',
          name: 'Dashboard',
          text: 'Dashboard content',
          visible: true,
          enabled: true,
          bounds: { left: 0, top: 0, width: 800, height: 600 },
        },
      ],
      screenshotRef: null,
      networkSummary: [],
      consoleSummary: [],
      truncated: false,
      redacted: true,
    },
  );
  await assert.rejects(
    coordinator.recordAuthCriterion(
      secondScope,
      proof,
      session.sessionId,
      {
        criterionId: 'agent_login_completed',
        result: 'passed',
        reason: 'Login succeeded',
        evidenceRefs: [snapshotId],
      },
      snapshotId,
    ),
    (error) => error.code === 'VALIDATION_ERROR',
    'an unfinished intent in the current login session still blocks the gate',
  );
  await root.query(
    "UPDATE action_intents SET outcome='succeeded',result_hash=$2,execution_state='completed' WHERE id=$1",
    [currentIntentId, 'b'.repeat(64)],
  );
  const gate = await coordinator.recordAuthCriterion(
    secondScope,
    proof,
    session.sessionId,
    {
      criterionId: 'agent_login_completed',
      result: 'passed',
      reason: 'Login succeeded',
      evidenceRefs: [snapshotId],
    },
    snapshotId,
  );
  assert.ok(gate.gateId);
  const gateRow = (
    await root.query(
      'SELECT auth_session_id,auth_epoch,result FROM auth_success_gates WHERE id=$1',
      [gate.gateId],
    )
  ).rows[0];
  assert.equal(gateRow.auth_session_id, session.sessionId);
  assert.equal(gateRow.result, 'passed');
});

test('P16 #1: after a real P10 deferral (fencing token 2) the executor signs in and passes the gate despite lease-one ordinary actions', async () => {
  await reset();
  const seeded = await seedRun();
  const first = await coordinator.claim(scope('p16-defer-first'), 45);
  assert.equal(first?.task.id, seeded.taskIds[0]);
  assert.equal(first.fencingToken, 1);
  await root.query(
    "UPDATE jobs SET result=COALESCE(result,'{}'::jsonb)||jsonb_build_object('authContextId',$2::text) WHERE id=$1",
    [first.task.id, randomUUID()],
  );
  // Two ordinary actions settled in lease one: outcome set, execution_state
  // left at the 'issued' default, no auth session.
  for (const tool of ['click', 'fill']) {
    const reservationId = randomUUID();
    await root.query(
      `INSERT INTO budget_reservations(
         id,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,charged,status
       ) VALUES ($1,$2,$3,$4,$5,$6,'action',$7,$8,'settled')`,
      [
        reservationId,
        project.id,
        seeded.runId,
        first.task.id,
        randomUUID(),
        first.fencingToken,
        { actions: 1 },
        { actions: 1 },
      ],
    );
    await root.query(
      `INSERT INTO action_intents(
         id,project_id,run_id,task_id,fencing_token,context_version,reservation_id,
         tool_call,outcome,result_hash
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'succeeded',$9)`,
      [
        randomUUID(),
        project.id,
        seeded.runId,
        first.task.id,
        first.fencingToken,
        first.contextVersion,
        reservationId,
        { tool, args: { target: 'x' } },
        'c'.repeat(64),
      ],
    );
  }
  // The model profile's breaker is open: P10 defers the task for real.
  await root.query(
    `INSERT INTO model_profile_circuit_breakers(profile_id,state,consecutive_failures,trip_count,opened_at,cooldown_until)
     VALUES ($1,'open',3,1,clock_timestamp(),clock_timestamp()+interval '5 minutes')
     ON CONFLICT (profile_id) DO UPDATE SET state='open',opened_at=EXCLUDED.opened_at,cooldown_until=EXCLUDED.cooldown_until`,
    [model.id],
  );
  try {
    assert.equal(
      await deferTaskForModelOutage(
        coordinator,
        scope('p16-defer-first'),
        proofOf(first),
        { code: 'SERVICE_UNAVAILABLE' },
      ),
      true,
    );
  } finally {
    await root.query(
      'DELETE FROM model_profile_circuit_breakers WHERE profile_id=$1',
      [model.id],
    );
  }
  const requeued = (
    await root.query(
      `SELECT j.status,
         (SELECT count(*)::int FROM task_leases WHERE task_id=j.id AND released_at IS NULL) AS open_leases,
         (SELECT count(*)::int FROM action_intents WHERE task_id=j.id AND execution_state='issued' AND auth_session_id IS NULL) AS issued_ordinary
       FROM jobs j WHERE j.id=$1`,
      [first.task.id],
    )
  ).rows[0];
  assert.deepEqual(requeued, {
    status: 'queued',
    open_leases: 0,
    issued_ordinary: 2,
  });
  await root.query(
    "UPDATE jobs SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [first.task.id],
  );
  await root.query('DELETE FROM run_model_outage_waits WHERE run_id=$1', [
    seeded.runId,
  ]);
  await root.query(
    `INSERT INTO run_auth_scopes(
       project_id,run_id,auth_profile_id,auth_profile_version,context_version,status
     ) VALUES ($1,$2,$3,$4,1,'initializing')`,
    [project.id, seeded.runId, profile.id, profile.version],
  );
  const secondScope = scope('p16-defer-second');
  const second = await coordinator.claim(secondScope, 45);
  assert.equal(second?.task.id, first.task.id);
  assert.equal(second.fencingToken, 2);
  const proof = proofOf(second);
  const session = await coordinator.allocateAuthSession(secondScope, proof);
  const { activationTicket } = await coordinator.issueAuthActivationTicket(
    secondScope,
    proof,
    session.sessionId,
  );
  await coordinator.activateAuthSession(
    secondScope,
    proof,
    session.sessionId,
    activationTicket,
  );
  // This session's own sign-in action, completed through the auth CAS states.
  const reservationId = randomUUID();
  await root.query(
    `INSERT INTO budget_reservations(
       id,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,charged,status
     ) VALUES ($1,$2,$3,$4,$5,$6,'action',$7,$7,'settled')`,
    [
      reservationId,
      project.id,
      seeded.runId,
      second.task.id,
      randomUUID(),
      second.fencingToken,
      { actions: 1 },
    ],
  );
  const authIntent = randomUUID();
  await root.query(
    `INSERT INTO action_intents(
       id,project_id,run_id,task_id,fencing_token,context_version,reservation_id,
       tool_call,outcome,auth_session_id,auth_epoch,execution_state
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9,$10,'started')`,
    [
      authIntent,
      project.id,
      seeded.runId,
      second.task.id,
      second.fencingToken,
      second.contextVersion,
      reservationId,
      { action: 'submit_auth' },
      session.sessionId,
      session.authEpoch,
    ],
  );
  const snapshotId = randomUUID();
  await coordinator.recordAuthObservation(
    secondScope,
    proof,
    session.sessionId,
    {
      snapshotId,
      pageId: randomUUID(),
      frameIds: ['main'],
      displayUrl: ORIGIN + '/dashboard',
      title: 'Dashboard',
      responseStatus: 200,
      capturedAt: new Date().toISOString(),
      stateVersion: 1,
      viewport: { width: 1280, height: 720 },
      nodes: [
        {
          nodeId: 'main',
          frameId: 'main',
          role: 'main',
          name: 'Dashboard',
          text: 'Dashboard content',
          visible: true,
          enabled: true,
          bounds: { left: 0, top: 0, width: 800, height: 600 },
        },
      ],
      screenshotRef: null,
      networkSummary: [],
      consoleSummary: [],
      truncated: false,
      redacted: true,
    },
  );
  const criterion = {
    criterionId: 'agent_login_completed',
    result: 'passed',
    reason: 'Login succeeded',
    evidenceRefs: [snapshotId],
  };
  // A started (not completed) sign-in action of this session still blocks.
  await assert.rejects(
    coordinator.recordAuthCriterion(
      secondScope,
      proof,
      session.sessionId,
      criterion,
      snapshotId,
    ),
    (error) => error.code === 'VALIDATION_ERROR',
  );
  await root.query(
    "UPDATE action_intents SET outcome='succeeded',result_hash=$2,execution_state='completed' WHERE id=$1",
    [authIntent, 'd'.repeat(64)],
  );
  const gate = await coordinator.recordAuthCriterion(
    secondScope,
    proof,
    session.sessionId,
    criterion,
    snapshotId,
  );
  assert.ok(gate.gateId);
});

test('two sessions racing to sign in with the same profile version: exactly one in-flight login, no deadlock; its credential failure blocks the other session', async () => {
  await reset();
  const first = await seedRun();
  const second = await seedRun();
  const leases = await claimAll(2);
  const a = leases.get(first.taskIds[0]);
  const b = leases.get(second.taskIds[0]);

  // Hold the profile row so both allocations queue at the same lock, then
  // release them together.
  const gate = await root.connect();
  let results;
  try {
    await gate.query('BEGIN');
    await gate.query('SELECT 1 FROM auth_profiles WHERE id=$1 FOR UPDATE', [
      profile.id,
    ]);
    const racing = Promise.allSettled([allocate(a), allocate(b)]);
    let waiting = 0;
    for (let i = 0; i < 50 && waiting < 2; i += 1) {
      await sleep(40);
      waiting = Number(
        (
          await root.query(
            "SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%FOR SHARE OF p%'",
          )
        ).rows[0].n,
      );
    }
    assert.equal(waiting, 2, 'both allocations wait on the profile lock');
    await gate.query('COMMIT');
    results = await Promise.race([
      racing,
      sleep(15000).then(() => {
        throw new Error('allocation race did not settle (deadlock?)');
      }),
    ]);
  } finally {
    gate.release();
  }
  const won = results.filter((r) => r.status === 'fulfilled');
  const lost = results.filter((r) => r.status === 'rejected');
  assert.equal(won.length, 1, 'exactly one sign-in admitted');
  assert.equal(lost.length, 1);
  assert.equal(lost[0].reason.code, 'RATE_LIMITED');
  assert.notEqual(lost[0].reason.message, AUTH_PROFILE_BREAKER_MESSAGE);
  const winner = won[0].value;
  const [winnerLease, loserLease] =
    winner.taskId === a.lease.task.id ? [a, b] : [b, a];
  assert.deepEqual(
    (await heldLocks()).map((row) => row.auth_session_id),
    [winner.sessionId],
  );
  // The loser's rolled-back attempt left no session behind.
  assert.equal(
    (
      await root.query(
        'SELECT count(*)::int AS n FROM auth_execution_sessions WHERE task_id=$1',
        [loserLease.lease.task.id],
      )
    ).rows[0].n,
    0,
  );

  // The winner's sign-in is rejected for its credentials.
  await coordinator.endAuthSession(
    winnerLease.scope,
    proofOf(winnerLease.lease),
    winner.sessionId,
    'credentials_invalid',
  );
  const breaker = (
    await root.query(
      'SELECT auth_profile_version, reason_code, source_session_id FROM auth_profile_login_breakers WHERE project_id=$1 AND auth_profile_id=$2',
      [project.id, profile.id],
    )
  ).rows;
  assert.deepEqual(breaker, [
    {
      auth_profile_version: profile.version,
      reason_code: 'invalid_credentials',
      source_session_id: winner.sessionId,
    },
  ]);
  assert.deepEqual(await heldLocks(), [], 'a failed attempt releases its lock');
  breakerVersion = profile.version;

  // The other session's next attempt never reaches the login page.
  await assert.rejects(allocate(loserLease), (error) => {
    assert.equal(error.code, 'RATE_LIMITED');
    assert.equal(error.message, AUTH_PROFILE_BREAKER_MESSAGE);
    return true;
  });
  // ...and the bounded sign-in retry refuses to requeue behind a breaker.
  assert.equal(
    await deferTaskForSignInRetry(
      coordinator,
      loserLease.scope,
      proofOf(loserLease.lease),
      { code: 'RATE_LIMITED' },
    ),
    false,
  );
  // A brand-new session is blocked too.
  const third = await seedRun();
  const thirdLease = (await claimAll(1)).get(third.taskIds[0]);
  await assert.rejects(allocate(thirdLease), (error) => {
    assert.equal(error.message, AUTH_PROFILE_BREAKER_MESSAGE);
    return true;
  });
  // Credential material is refused for any still-open session of that version.
  const audit = (
    await root.query(
      'SELECT redacted_summary::text AS summary FROM audit_log WHERE project_id=$1',
      [project.id],
    )
  ).rows.map((row) => row.summary);
  assert.ok(!audit.some((summary) => summary.includes('qa_user')));

  // Updating the profile creates a new version: the breaker no longer applies.
  profile = await configs.updateAuthProfile(
    asActor(owner),
    project.id,
    profile.id,
    {
      expectedVersion: profile.version,
      name: 'Breaker Shared Login v2',
    },
  );
  assert.equal(profile.version, breakerVersion + 1);
  const fresh = await allocate(thirdLease);
  assert.equal(fresh.profileVersion, profile.version);
  assert.equal(
    (
      await root.query(
        'SELECT count(*)::int AS n FROM auth_profile_login_breakers WHERE auth_profile_id=$1',
        [profile.id],
      )
    ).rows[0].n,
    1,
    'the old version keeps its audit row',
  );
});

test('signIn.failed counts refused sign-ins only: credentials_invalid sessions and explicit agent blocks, never provider failures or contention', async () => {
  await reset();
  const run = await seedRun({ jobs: 5 });
  const leases = await claimAll(5);
  const [invalidTask, agentTask, timeoutTask, contendedTask, okTask] =
    run.taskIds;
  const invalid = await allocate(leases.get(invalidTask));
  await coordinator.endAuthSession(
    leases.get(invalidTask).scope,
    proofOf(leases.get(invalidTask).lease),
    invalid.sessionId,
    'credentials_invalid',
  );
  const failures = new Map([
    [
      invalidTask,
      {
        reasonCode: 'AGENT_LOGIN_BLOCKED',
        text: AUTH_PROFILE_BREAKER_MESSAGE,
        credentialRisk: true,
      },
    ],
    [
      agentTask,
      { reasonCode: 'AGENT_LOGIN_BLOCKED', text: '页面提示：登录失败' },
    ],
    [
      timeoutTask,
      {
        reasonCode: 'MODEL_TIMEOUT',
        text: '登录代理调用失败（MODEL_TIMEOUT）',
      },
    ],
    [contendedTask, { reasonCode: 'RATE_LIMITED', text: '账号被占用' }],
  ]);
  let finished = 0;
  for (const [taskId, failure] of failures) {
    finished += 1;
    await root.query(
      "UPDATE jobs SET status='succeeded',lease_until=NULL,finished_at=clock_timestamp()+$3::integer*interval '1 millisecond',result=COALESCE(result,'{}'::jsonb)||jsonb_build_object('signInFailure',$2::jsonb) WHERE id=$1",
      [taskId, JSON.stringify(failure), finished],
    );
  }
  await root.query(
    "UPDATE jobs SET status='succeeded',lease_until=NULL WHERE id=$1",
    [okTask],
  );
  const context = await coordinator.tx(async (client) =>
    coordinator.sessions.context(
      client,
      await runDTO(client, project.id, run.runId),
    ),
  );
  assert.equal(context.signIn.failed, 2);
  assert.equal(context.signIn.succeeded, 0);
  assert.equal(context.signIn.lastFailure, '页面提示：登录失败');
});

test('sign-in retry on PostgreSQL: contention requeues without touching the holder lock; a provider failure backs off; a submitted attempt is never replayed', async () => {
  await reset();
  const run = await seedRun({ jobs: 3 });
  const leases = await claimAll(3);
  const [holderTask, waiterTask, submitTask] = run.taskIds;
  const holder = await allocate(leases.get(holderTask));
  // Same run, same account: the second task's allocation is refused.
  await assert.rejects(allocate(leases.get(waiterTask)), (error) => {
    assert.equal(error.code, 'RATE_LIMITED');
    return true;
  });
  const waiter = leases.get(waiterTask);
  assert.equal(
    await deferTaskForSignInRetry(
      coordinator,
      waiter.scope,
      proofOf(waiter.lease),
      {
        code: 'RATE_LIMITED',
      },
    ),
    true,
  );
  const requeued = (
    await root.query(
      `SELECT j.status, j.worker_id, j.result->'signInRetry' AS retry,
         extract(epoch FROM j.available_at - clock_timestamp()) AS wait,
         (SELECT bool_and(l.released_at IS NOT NULL) FROM task_leases l WHERE l.task_id=j.id) AS released,
         (SELECT count(*)::int FROM budget_reservations b WHERE b.task_id=j.id AND b.kind='concurrency' AND b.status='reserved') AS slots
       FROM jobs j WHERE j.id=$1`,
      [waiterTask],
    )
  ).rows[0];
  assert.equal(requeued.status, 'queued');
  assert.equal(requeued.worker_id, null);
  assert.equal(requeued.released, true);
  assert.equal(requeued.slots, 0);
  assert.equal(typeof requeued.retry.contentionSince, 'string');
  assert.ok(
    requeued.wait > SIGN_IN_CONTENTION_RETRY_SECONDS - 5 &&
      requeued.wait <= SIGN_IN_CONTENTION_RETRY_SECONDS,
    String(requeued.wait),
  );
  assert.deepEqual(
    (await heldLocks()).map((row) => row.auth_session_id),
    [holder.sessionId],
    "the holder's in-flight sign-in keeps its lock",
  );
  const scheduled = (
    await root.query(
      "SELECT redacted_summary FROM audit_log WHERE project_id=$1 AND action='auth.sign_in.retry_scheduled'",
      [project.id],
    )
  ).rows;
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].redacted_summary.contention, true);

  // The holder's model call times out before any submit: its own retry.
  const holderLease = leases.get(holderTask);
  await coordinator.endAuthSession(
    holderLease.scope,
    proofOf(holderLease.lease),
    holder.sessionId,
    'failed',
  );
  assert.deepEqual(await heldLocks(), []);
  assert.equal(
    await deferTaskForSignInRetry(
      coordinator,
      holderLease.scope,
      proofOf(holderLease.lease),
      {
        code: 'MODEL_TIMEOUT',
      },
    ),
    true,
  );
  const backoff = (
    await root.query(
      "SELECT status, result->'signInRetry' AS retry, extract(epoch FROM available_at - clock_timestamp()) AS wait FROM jobs WHERE id=$1",
      [holderTask],
    )
  ).rows[0];
  assert.equal(backoff.status, 'queued');
  assert.equal(backoff.retry.providerRetries, 1);
  assert.ok(
    backoff.wait > SIGN_IN_RETRY_DELAYS_SECONDS[0] - 5 &&
      backoff.wait <= SIGN_IN_RETRY_DELAYS_SECONDS[0],
  );

  // A submit intent was recorded: the outcome is unknown, never replayed.
  const submitLease = leases.get(submitTask);
  const submitter = await allocate(submitLease);
  const reservationId = randomUUID();
  await root.query(
    "INSERT INTO budget_reservations(id,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,status) VALUES ($1,$2,$3,$4,$5,$6,'action','{}'::jsonb,'reserved')",
    [
      reservationId,
      project.id,
      run.runId,
      submitTask,
      randomUUID(),
      submitLease.lease.fencingToken,
    ],
  );
  await root.query(
    `INSERT INTO action_intents(id,project_id,run_id,task_id,fencing_token,context_version,reservation_id,tool_call,outcome,auth_session_id,auth_epoch,execution_state)
     VALUES ($1,$2,$3,$4,$5,1,$6,$7,'pending',$8,$9,'started')`,
    [
      randomUUID(),
      project.id,
      run.runId,
      submitTask,
      submitLease.lease.fencingToken,
      reservationId,
      { name: 'submit_auth', args: { slot: 'submit' } },
      submitter.sessionId,
      submitter.authEpoch,
    ],
  );
  await coordinator.endAuthSession(
    submitLease.scope,
    proofOf(submitLease.lease),
    submitter.sessionId,
    'failed',
  );
  assert.equal(
    await deferTaskForSignInRetry(
      coordinator,
      submitLease.scope,
      proofOf(submitLease.lease),
      {
        code: 'MODEL_TIMEOUT',
      },
    ),
    false,
  );
  assert.equal(
    (await root.query('SELECT status FROM jobs WHERE id=$1', [submitTask]))
      .rows[0].status,
    'running',
  );

  // The requeued waiter is claimable again after its backoff and signs in.
  await root.query(
    "UPDATE jobs SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [waiterTask],
  );
  const again = await claimAll(1);
  const reclaimed = again.get(waiterTask);
  assert.ok(reclaimed, 'the same job is claimed again');
  assert.ok(reclaimed.lease.fencingToken > waiter.lease.fencingToken);
  const second = await allocate(reclaimed);
  assert.equal(second.taskId, waiterTask);
});

test('an expired lease releases the in-flight sign-in lock so the account is not stuck', async () => {
  await reset();
  const run = await seedRun({ jobs: 1 });
  const lease = (await claimAll(1)).get(run.taskIds[0]);
  const session = await allocate(lease);
  assert.deepEqual(
    (await heldLocks()).map((row) => row.auth_session_id),
    [session.sessionId],
  );
  await root.query(
    "UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
    [run.taskIds[0]],
  );
  await root.query(
    "UPDATE task_leases SET lease_until=clock_timestamp()-interval '1 second' WHERE task_id=$1",
    [run.taskIds[0]],
  );
  await coordinator.tick(project.id);
  assert.deepEqual(await heldLocks(), []);
  const ended = (
    await root.query(
      'SELECT status, end_reason FROM auth_execution_sessions WHERE id=$1',
      [session.sessionId],
    )
  ).rows[0];
  assert.deepEqual(ended, { status: 'ended', end_reason: 'interrupted' });
});

// --- Bounded parallel sign-ins (KNOWN_GOOD_SIGN_IN_CONCURRENCY) ---

/** Queues every allocation on the profile row lock, releases them together,
 * and fails instead of hanging if they deadlock. */
async function race(entries) {
  const gate = await root.connect();
  let open = true;
  try {
    await gate.query('BEGIN');
    await gate.query('SELECT 1 FROM auth_profiles WHERE id=$1 FOR UPDATE', [
      profile.id,
    ]);
    const racing = Promise.allSettled(entries.map(allocate));
    let waiting = 0;
    for (let i = 0; i < 100 && waiting < entries.length; i += 1) {
      await sleep(40);
      waiting = Number(
        (
          await root.query(
            "SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%FOR SHARE OF p%'",
          )
        ).rows[0].n,
      );
    }
    assert.equal(
      waiting,
      entries.length,
      'every allocation waits on the profile lock',
    );
    await gate.query('COMMIT');
    open = false;
    return await Promise.race([
      racing,
      sleep(15000).then(() => {
        throw new Error('allocation race did not settle (deadlock?)');
      }),
    ]);
  } finally {
    if (open) await gate.query('ROLLBACK').catch(() => {});
    gate.release();
  }
}

/** Seeds history: ends a session with the given outcome, as its task would. */
async function finishSession(sessionId, endReason) {
  await root.query(
    "UPDATE auth_execution_sessions SET status='ended',ended_at=clock_timestamp(),end_reason=$2 WHERE id=$1",
    [sessionId, endReason],
  );
  await root.query(
    "UPDATE auth_profile_run_locks SET status='released',released_at=clock_timestamp(),release_reason='test_seed' WHERE auth_session_id=$1 AND status='held'",
    [sessionId],
  );
}

async function signedInBefore() {
  const run = await seedRun();
  const lease = (await claimAll(1)).get(run.taskIds[0]);
  const session = await allocate(lease);
  await finishSession(session.sessionId, 'signed_in');
}

const inFlight = async () =>
  (
    await root.query(
      "SELECT count(*)::int AS n FROM auth_execution_sessions WHERE project_id=$1 AND auth_profile_id=$2 AND purpose='initializer' AND status IN ('allocated','active')",
      [project.id, profile.id],
    )
  ).rows[0].n;
const sessionsOfTask = async (entry) =>
  (
    await root.query(
      'SELECT count(*)::int AS n FROM auth_execution_sessions WHERE task_id=$1',
      [entry.lease.task.id],
    )
  ).rows[0].n;

async function freshEntries(count) {
  const runs = [];
  for (let i = 0; i < count; i += 1) runs.push(await seedRun());
  const leases = await claimAll(count);
  return runs.map((run) => leases.get(run.taskIds[0]));
}

function outcome(entries, results) {
  const won = [];
  const lost = [];
  results.forEach((result, i) => {
    if (result.status === 'fulfilled')
      won.push({ entry: entries[i], binding: result.value });
    else {
      assert.equal(result.reason.code, 'RATE_LIMITED');
      assert.notEqual(result.reason.message, AUTH_PROFILE_BREAKER_MESSAGE);
      lost.push(entries[i]);
    }
  });
  return { won, lost };
}

test('known-good version: five sessions racing admit exactly 3, no deadlock; the rest requeue as contention; expired leases free the slots', async () => {
  assert.equal(KNOWN_GOOD_SIGN_IN_CONCURRENCY, 3);
  await reset();
  await signedInBefore();
  const entries = await freshEntries(5);
  const { won, lost } = outcome(entries, await race(entries));
  assert.equal(won.length, 3, 'exactly three sign-ins admitted');
  assert.equal(lost.length, 2);
  assert.equal(await inFlight(), 3);
  assert.deepEqual(
    await heldLocks(),
    [],
    'parallel admissions take no single-flight run lock',
  );
  for (const loser of lost) assert.equal(await sessionsOfTask(loser), 0);

  // A refused task is requeued as contention after 15 s, not blocked.
  assert.equal(
    await deferTaskForSignInRetry(
      coordinator,
      lost[0].scope,
      proofOf(lost[0].lease),
      { code: 'RATE_LIMITED' },
    ),
    true,
  );
  const requeued = (
    await root.query(
      "SELECT status, result->'signInRetry' AS retry, extract(epoch FROM available_at - clock_timestamp()) AS wait FROM jobs WHERE id=$1",
      [lost[0].lease.task.id],
    )
  ).rows[0];
  assert.equal(requeued.status, 'queued');
  assert.equal(requeued.retry.lastCode, 'RATE_LIMITED');
  assert.equal(typeof requeued.retry.contentionSince, 'string');
  assert.ok(
    requeued.wait > SIGN_IN_CONTENTION_RETRY_SECONDS - 5 &&
      requeued.wait <= SIGN_IN_CONTENTION_RETRY_SECONDS,
    String(requeued.wait),
  );

  // Expired leases free their slots: tick ends the three sessions as
  // interrupted. That unknown outcome is now the latest, so the account is
  // back to one sign-in at a time, under the single-flight lock.
  for (const { entry } of won) {
    await root.query(
      "UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [entry.lease.task.id],
    );
    await root.query(
      "UPDATE task_leases SET lease_until=clock_timestamp()-interval '1 second' WHERE task_id=$1",
      [entry.lease.task.id],
    );
  }
  await coordinator.tick(project.id);
  assert.equal(await inFlight(), 0);
  const ended = (
    await root.query(
      'SELECT DISTINCT status, end_reason FROM auth_execution_sessions WHERE id = ANY($1::uuid[])',
      [won.map(({ binding }) => binding.sessionId)],
    )
  ).rows;
  assert.deepEqual(ended, [{ status: 'ended', end_reason: 'interrupted' }]);
  // (Tick requeued those jobs; keep them out of the next claim.)
  await root.query(
    "UPDATE jobs SET status='cancelled',lease_until=NULL,worker_id=NULL WHERE id = ANY($1::uuid[]) AND status='queued'",
    [won.map(({ entry }) => entry.lease.task.id)],
  );
  const next = await allocate(lost[1]);
  assert.equal(next.taskId, lost[1].lease.task.id);
  assert.deepEqual(
    (await heldLocks()).map((row) => row.auth_session_id),
    [next.sessionId],
  );
  const [extra] = await freshEntries(1);
  await assert.rejects(allocate(extra), (error) => {
    assert.equal(error.code, 'RATE_LIMITED');
    assert.notEqual(error.message, AUTH_PROFILE_BREAKER_MESSAGE);
    return true;
  });
});

test('unknown or failed history: racing sessions admit exactly one; a success restores parallel sign-ins', async () => {
  await reset();
  // A new version has no finished sign-in yet.
  profile = await configs.updateAuthProfile(
    asActor(owner),
    project.id,
    profile.id,
    {
      expectedVersion: profile.version,
      name: 'Breaker Shared Login v' + (profile.version + 1),
    },
  );
  const entries = await freshEntries(3);
  let { won, lost } = outcome(entries, await race(entries));
  assert.equal(won.length, 1, 'unknown: exactly one admitted');
  assert.equal(won[0].binding.profileVersion, profile.version);
  assert.deepEqual(
    (await heldLocks()).map((row) => row.auth_session_id),
    [won[0].binding.sessionId],
  );

  // The lone attempt fails without a credential verdict: still one at a time.
  await coordinator.endAuthSession(
    won[0].entry.scope,
    proofOf(won[0].entry.lease),
    won[0].binding.sessionId,
    'failed',
  );
  assert.deepEqual(await heldLocks(), []);
  ({ won, lost } = outcome(lost, await race(lost)));
  assert.equal(won.length, 1, 'after a failure: exactly one admitted');
  assert.equal(lost.length, 1);

  // It signs in: the version is known-good and three run side by side.
  await finishSession(won[0].binding.sessionId, 'signed_in');
  const more = [...lost, ...(await freshEntries(2))];
  ({ won, lost } = outcome(more, await race(more)));
  assert.equal(won.length, 3);
  assert.equal(lost.length, 0);
  assert.deepEqual(await heldLocks(), []);
});

test('a credential failure in one parallel sign-in opens the breaker and stops the others', async () => {
  await reset();
  await signedInBefore();
  const entries = await freshEntries(3);
  const { won } = outcome(entries, await race(entries));
  assert.equal(won.length, 3);
  const [failing, ...others] = won;
  await coordinator.endAuthSession(
    failing.entry.scope,
    proofOf(failing.entry.lease),
    failing.binding.sessionId,
    'credentials_invalid',
  );
  const isBreaker = (error) => {
    assert.equal(error.code, 'RATE_LIMITED');
    assert.equal(error.message, AUTH_PROFILE_BREAKER_MESSAGE);
    return true;
  };
  for (const { entry, binding } of others) {
    // No further credential action for the sign-ins still in flight...
    await assert.rejects(
      coordinator.grantAuth(entry.scope, proofOf(entry.lease), {
        sessionId: binding.sessionId,
        requestId: randomUUID(),
        action: 'navigate_auth',
        slot: 'login_url',
      }),
      isBreaker,
    );
    // ...and no renewed admission.
    await assert.rejects(allocate(entry), isBreaker);
  }
  const [late] = await freshEntries(1);
  await assert.rejects(allocate(late), isBreaker);
  assert.equal(await sessionsOfTask(late), 0);
});
