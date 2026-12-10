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
  deferTaskForInvalidImportedAuth,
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

test('shared_state capture atomically signs in its creator; a fresh child imports, invalidates on trusted 401, then receives one recapture election', async () => {
  await reset();
  const seeded = await seedRun({ jobs: 2 });
  const first = await coordinator.claim(scope('shared-capture-leader'), 45);
  assert.equal(first?.task.id, seeded.taskIds[0]);
  const leaderScope = scope('shared-capture-leader');
  const firstProof = proofOf(first);
  const firstWork = await coordinator.work(leaderScope, firstProof);
  assert.equal(firstWork.signIn, true);
  assert.equal(firstWork.captureSharedState, true);

  const allocated = await coordinator.allocateAuthSession(
    leaderScope,
    firstProof,
  );
  const { activationTicket } = await coordinator.issueAuthActivationTicket(
    leaderScope,
    firstProof,
    allocated.sessionId,
  );
  await coordinator.activateAuthSession(
    leaderScope,
    firstProof,
    allocated.sessionId,
    activationTicket,
  );
  const snapshotId = randomUUID();
  await coordinator.recordAuthObservation(
    leaderScope,
    firstProof,
    allocated.sessionId,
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
  const gate = await coordinator.recordAuthCriterion(
    leaderScope,
    firstProof,
    allocated.sessionId,
    {
      criterionId: 'agent_login_completed',
      result: 'passed',
      reason: 'Login succeeded',
      evidenceRefs: [snapshotId],
    },
    snapshotId,
  );
  const issued = await coordinator.issueCaptureGrant(
    leaderScope,
    firstProof,
    allocated.sessionId,
    gate.gateId,
  );
  await coordinator.beginAuthCapture(
    leaderScope,
    firstProof,
    allocated.sessionId,
    issued.grant.grantId,
    issued.captureTicket,
  );
  const captured = await coordinator.captureAndFinishSharedAuthState(
    leaderScope,
    firstProof,
    allocated.sessionId,
    issued.grant.grantId,
    issued.captureTicket,
    { cookies: [], origins: [] },
  );
  assert.equal(captured.runId, seeded.runId);
  const creator = (
    await root.query(
      'SELECT status,end_reason FROM auth_execution_sessions WHERE id=$1',
      [allocated.sessionId],
    )
  ).rows[0];
  assert.deepEqual(creator, { status: 'ended', end_reason: 'signed_in' });
  assert.equal(
    (await root.query('SELECT status FROM jobs WHERE id=$1', [first.task.id]))
      .rows[0].status,
    'running',
    'shared capture must not finish the child job',
  );

  const second = await coordinator.claim(scope('shared-state-importer'), 45);
  assert.equal(second?.task.id, seeded.taskIds[1]);
  const importerScope = scope('shared-state-importer');
  const secondProof = proofOf(second);
  const importedWork = await coordinator.work(importerScope, secondProof);
  assert.equal(importedWork.authStateId, captured.authStateId);
  assert.equal(importedWork.signIn, undefined);
  assert.equal(importedWork.captureSharedState, undefined);

  const importer = await coordinator.allocateAuthImporterSession(
    importerScope,
    secondProof,
    captured.authStateId,
  );
  const importTicket = await coordinator.issueAuthActivationTicket(
    importerScope,
    secondProof,
    importer.sessionId,
  );
  await coordinator.activateAuthSession(
    importerScope,
    secondProof,
    importer.sessionId,
    importTicket.activationTicket,
  );
  const permit = await coordinator.grantAuthImport(
    importerScope,
    secondProof,
    importer.sessionId,
  );
  const prepared = await coordinator.prepareAuthImport(
    importerScope,
    secondProof,
    importer.sessionId,
    permit.grantId,
  );
  assert.equal(prepared.grant.authStateId, captured.authStateId);
  assert.deepEqual(prepared.state, { cookies: [], origins: [] });
  const receipt = await coordinator.beginAuthImport(
    importerScope,
    secondProof,
    importer.sessionId,
    permit.grantId,
  );
  await coordinator.recordAuthImport(
    importerScope,
    secondProof,
    importer.sessionId,
    permit.grantId,
    receipt,
    { status: 'succeeded' },
  );
  assert.equal(
    await deferTaskForInvalidImportedAuth(
      coordinator,
      importerScope,
      secondProof,
      {
        sessionId: importer.sessionId,
        authStateId: captured.authStateId,
        reason: 'http_unauthorized',
      },
    ),
    true,
  );
  const invalidated = (
    await root.query(
      `SELECT s.status,s.current_state_id,s.auth_epoch,a.status AS state_status,
              j.status AS task_status,j.result->>'sharedAuthStateRetryCount' AS retry_count
       FROM run_auth_scopes s
       JOIN jobs j ON j.project_id=s.project_id AND j.run_id=s.run_id AND j.id=$3
       LEFT JOIN run_auth_states a ON a.project_id=s.project_id AND a.run_id=s.run_id AND a.id=$4
       WHERE s.project_id=$1 AND s.run_id=$2`,
      [project.id, seeded.runId, second.task.id, captured.authStateId],
    )
  ).rows[0];
  assert.equal(invalidated.status, 'initializing');
  assert.equal(invalidated.current_state_id, null);
  assert.equal(invalidated.auth_epoch, allocated.authEpoch + 1);
  assert.equal(invalidated.state_status, 'revoked');
  assert.equal(invalidated.task_status, 'queued');
  assert.equal(invalidated.retry_count, '1');

  await root.query(
    "UPDATE jobs SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [second.task.id],
  );
  const recaptureLease = await coordinator.claim(importerScope, 45);
  assert.equal(recaptureLease?.task.id, second.task.id);
  const recaptureWork = await coordinator.work(
    importerScope,
    proofOf(recaptureLease),
  );
  assert.equal(recaptureWork.authStateId, null);
  assert.equal(recaptureWork.signIn, true);
  assert.equal(recaptureWork.captureSharedState, true);
  const nextEpoch = (
    await root.query(
      'SELECT auth_epoch FROM run_auth_scopes WHERE project_id=$1 AND run_id=$2',
      [project.id, seeded.runId],
    )
  ).rows[0].auth_epoch;
  assert.equal(nextEpoch, allocated.authEpoch + 1);
  // Later scenarios start from a version with no finished sign-in history.
  profile = await configs.updateAuthProfile(
    asActor(owner),
    project.id,
    profile.id,
    {
      expectedVersion: profile.version,
      name: 'Breaker Shared Login v' + (profile.version + 1),
    },
  );
});

test('two sessions racing to sign in with the same profile version: exactly one in-flight login, no deadlock; its credential failure blocks the other session', async () => {
  await reset();
  const first = await seedRun();
  const second = await seedRun();
  const leases = await claimAll(2);
  const a = leases.get(first.taskIds[0]);
  const b = leases.get(second.taskIds[0]);

  // Hold the profile row: one allocation waits there with the account's
  // admission lock, the other waits for that lock. Then release them.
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
            `SELECT count(*) AS n FROM pg_stat_activity
             WHERE wait_event_type='Lock'
               AND (query LIKE '%FOR SHARE OF p%'
                 OR query LIKE '%pg_advisory_xact_lock%')`,
          )
        ).rows[0].n,
      );
    }
    assert.equal(waiting, 2, 'both allocations wait on the account');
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

  // The refused tasks end in their blocked reports and leave the queue.
  await root.query("UPDATE jobs SET status='succeeded' WHERE id=$1", [
    loserLease.lease.task.id,
  ]);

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
  assert.equal(requeued.retry.source, 'contention');
  assert.equal(requeued.retry.queuePosition, 1);
  assert.equal(typeof requeued.retry.contentionAvailableAt, 'string');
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
  assert.equal(scheduled[0].redacted_summary.source, 'contention');
  assert.equal(scheduled[0].redacted_summary.queuePosition, 1);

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
  assert.equal(backoff.retry.source, 'provider');
  assert.equal(backoff.retry.contentionSince, null);
  assert.ok(
    backoff.wait > SIGN_IN_RETRY_DELAYS_SECONDS[0] - 5 &&
      backoff.wait <= SIGN_IN_RETRY_DELAYS_SECONDS[0],
  );

  // The waiter's live ticket would go first; park it while this part runs.
  await root.query(
    "UPDATE jobs SET available_at=clock_timestamp()+interval '60 seconds' WHERE id=$1",
    [waiterTask],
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

test('contention retries preserve a stable FIFO order across several waiters within the 60-minute cap', async () => {
  await reset();
  // Seed a successful sign-in to activate the existing, safety-bounded
  // known-good concurrency of three; do not raise that admission limit.
  const history = await seedRun({ jobs: 1 });
  const historyLease = (await claimAll(1)).get(history.taskIds[0]);
  const historySession = await allocate(historyLease);
  await finishSession(historySession.sessionId, 'signed_in');
  await root.query(
    "UPDATE jobs SET status='succeeded',lease_until=NULL,finished_at=clock_timestamp() WHERE id=$1",
    [history.taskIds[0]],
  );

  const run = await seedRun({ jobs: 5 });
  const leases = await claimAll(5);
  const holders = [];
  for (const taskId of run.taskIds.slice(0, 3))
    holders.push(await allocate(leases.get(taskId)));
  const waiters = run.taskIds.slice(3);
  for (const taskId of waiters)
    await assert.rejects(allocate(leases.get(taskId)), {
      code: 'RATE_LIMITED',
    });
  // Deliberately defer in reverse worker-response order: persisted admission
  // tickets, not deferral callback timing, must control the eventual FIFO.
  for (const taskId of [...waiters].reverse()) {
    const lease = leases.get(taskId);
    assert.equal(
      await deferTaskForSignInRetry(
        coordinator,
        lease.scope,
        proofOf(lease.lease),
        { code: 'RATE_LIMITED' },
      ),
      true,
    );
  }
  const scheduled = (
    await root.query(
      `SELECT id,available_at,result->'signInRetry' AS retry,
              (SELECT count(*)::int FROM budget_reservations b
                WHERE b.task_id=jobs.id AND b.kind='concurrency'
                  AND b.status='reserved') AS active_slots
       FROM jobs WHERE id=ANY($1::uuid[])`,
      [waiters],
    )
  ).rows;
  const byTask = new Map(scheduled.map((row) => [row.id, row]));
  const first = byTask.get(waiters[0]);
  const second = byTask.get(waiters[1]);
  assert.ok(first && second);
  assert.equal(first.retry.queuePosition, 1);
  assert.equal(second.retry.queuePosition, 2);
  assert.ok(
    new Date(first.available_at).getTime() <=
      new Date(second.available_at).getTime(),
    'earlier contention retains the earlier retry slot',
  );
  assert.equal(first.retry.source, 'contention');
  assert.equal(second.retry.source, 'contention');
  assert.equal(first.retry.providerRetries, 0);
  assert.equal(second.retry.providerRetries, 0);
  assert.equal(first.active_slots, 0);
  assert.equal(second.active_slots, 0);
  assert.ok(first.available_at < second.available_at);
  const scheduledAudit = await root.query(
    `SELECT redacted_summary->>'queuePosition' AS position
     FROM audit_log
     WHERE project_id=$1 AND action='auth.sign_in.retry_scheduled'
       AND redacted_summary->>'source'='contention'
       AND redacted_summary->>'taskId'=ANY($2::text[])
     ORDER BY (redacted_summary->>'queuePosition')::integer`,
    [project.id, waiters],
  );
  assert.deepEqual(
    scheduledAudit.rows.map((row) => Number(row.position)),
    [1, 2],
  );
  assert.ok(
    (await heldLocks()).every((row) =>
      holders.some((holder) => holder.sessionId === row.auth_session_id),
    ),
    'waiter requeues never release holders or weaken the breaker',
  );
});

test('a later contention ticket cannot take a newly freed sign-in slot ahead of the FIFO head', async () => {
  await reset();
  const history = await seedRun({ jobs: 1 });
  const historyLease = (await claimAll(1)).get(history.taskIds[0]);
  const historySession = await allocate(historyLease);
  await root.query(
    "UPDATE auth_execution_sessions SET status='ended',ended_at=clock_timestamp(),end_reason='signed_in' WHERE id=$1",
    [historySession.sessionId],
  );
  await root.query(
    "UPDATE jobs SET status='succeeded',lease_until=NULL,finished_at=clock_timestamp() WHERE id=$1",
    [history.taskIds[0]],
  );

  const run = await seedRun({ jobs: 5 });
  const leases = await claimAll(5);
  const holders = [];
  for (const taskId of run.taskIds.slice(0, 3))
    holders.push(await allocate(leases.get(taskId)));
  const waiters = run.taskIds.slice(3);
  for (const taskId of waiters)
    await assert.rejects(allocate(leases.get(taskId)), {
      code: 'RATE_LIMITED',
    });

  const tickets = (
    await root.query(
      `SELECT id,result->'signInRetry' AS retry FROM jobs WHERE id=ANY($1::uuid[])`,
      [waiters],
    )
  ).rows;
  const ticketById = new Map(tickets.map((row) => [row.id, row.retry]));
  assert.equal(ticketById.get(waiters[0]).queuePosition, 1);
  assert.equal(ticketById.get(waiters[1]).queuePosition, 2);

  // Free one slot, then deliberately let ticket #2 retry before ticket #1.
  // Capacity exists, but the transactionally persisted queue head still wins.
  await root.query(
    "UPDATE auth_execution_sessions SET status='ended',ended_at=clock_timestamp(),end_reason='model_transient' WHERE id=$1",
    [holders[0].sessionId],
  );
  await assert.rejects(allocate(leases.get(waiters[1])), {
    code: 'RATE_LIMITED',
  });
  const stillSecond = (
    await root.query(
      "SELECT result->'signInRetry' AS retry FROM jobs WHERE id=$1",
      [waiters[1]],
    )
  ).rows[0]?.retry;
  assert.equal(stillSecond?.queuePosition, 2);

  const firstRetry = await allocate(leases.get(waiters[0]));
  assert.equal(firstRetry.taskId, waiters[0]);
  await root.query(
    "UPDATE auth_execution_sessions SET status='ended',ended_at=clock_timestamp(),end_reason='model_transient' WHERE id=ANY($1::uuid[])",
    [
      [
        ...holders.slice(1).map((holder) => holder.sessionId),
        firstRetry.sessionId,
      ],
    ],
  );
});

test('a queued FIFO head idle for over 30 seconds no longer blocks an available login slot', async () => {
  await reset();
  await signedInBefore();
  const holdersRun = await seedRun({ jobs: 2 });
  const candidateRun = await seedRun({ jobs: 1 });
  const leases = await claimAll(3);
  const holders = [];
  for (const taskId of holdersRun.taskIds)
    holders.push(await allocate(leases.get(taskId)));
  const candidateLease = leases.get(candidateRun.taskIds[0]);

  const staleRun = await seedRun({ jobs: 1 });
  const staleTask = staleRun.taskIds[0];
  await root.query(
    `UPDATE jobs SET result=jsonb_build_object('signInRetry',jsonb_build_object(
       'lastCode','RATE_LIMITED','source','contention',
       'contentionSince',clock_timestamp()-interval '10 minutes',
       'queuePosition',1,'admittedAt',NULL)),
       available_at=clock_timestamp()-interval '31 seconds'
     WHERE id=$1`,
    [staleTask],
  );

  const admitted = await allocate(candidateLease);
  assert.equal(admitted.taskId, candidateRun.taskIds[0]);
  assert.equal(await inFlight(), 3);
  await root.query(
    "UPDATE auth_execution_sessions SET status='ended',ended_at=clock_timestamp(),end_reason='model_transient' WHERE id=ANY($1::uuid[])",
    [[...holders.map((session) => session.sessionId), admitted.sessionId]],
  );
});

test('known-good capacity admits one active ticket with one in-flight login and refuses two', async () => {
  await reset();
  await signedInBefore();
  const holderRun = await seedRun({ jobs: 1 });
  const candidatesRun = await seedRun({ jobs: 3 });
  const leases = await claimAll(4);
  const holder = await allocate(leases.get(holderRun.taskIds[0]));

  const ticketRun1 = await seedRun({ jobs: 1 });
  const ticket1 = ticketRun1.taskIds[0];
  await root.query(
    `UPDATE jobs SET result=jsonb_build_object('signInRetry',jsonb_build_object(
       'lastCode','RATE_LIMITED','source','contention',
       'contentionSince',clock_timestamp()-interval '2 minutes',
       'queuePosition',1,'admittedAt',NULL)),
       available_at=clock_timestamp()-interval '5 seconds'
     WHERE id=$1`,
    [ticket1],
  );
  const admitted = await allocate(leases.get(candidatesRun.taskIds[0]));
  assert.equal(admitted.taskId, candidatesRun.taskIds[0]);
  assert.equal(await inFlight(), 2);
  await finishSession(admitted.sessionId, 'model_transient');

  const ticketRun2 = await seedRun({ jobs: 1 });
  const ticket2 = ticketRun2.taskIds[0];
  await root.query(
    `UPDATE jobs SET result=jsonb_build_object('signInRetry',jsonb_build_object(
       'lastCode','RATE_LIMITED','source','contention',
       'contentionSince',clock_timestamp()-interval '1 minute',
       'queuePosition',2,'admittedAt',NULL)),
       available_at=clock_timestamp()-interval '5 seconds'
     WHERE id=$1`,
    [ticket2],
  );
  await assert.rejects(allocate(leases.get(candidatesRun.taskIds[1])), {
    code: 'RATE_LIMITED',
  });
  assert.equal(await inFlight(), 1);
  await finishSession(holder.sessionId, 'model_transient');
});

test('a successful ticket remains in diagnostics but is not a FIFO head after requeue', async () => {
  await reset();
  await signedInBefore();
  const holdersRun = await seedRun({ jobs: 2 });
  const ticketRun = await seedRun({ jobs: 1 });
  const candidateRun = await seedRun({ jobs: 1 });
  const leases = await claimAll(4);
  const holders = [];
  for (const taskId of holdersRun.taskIds)
    holders.push(await allocate(leases.get(taskId)));
  const ticketLease = leases.get(ticketRun.taskIds[0]);
  const candidateLease = leases.get(candidateRun.taskIds[0]);
  await root.query(
    `UPDATE jobs SET result=jsonb_build_object('authContextId',result->>'authContextId',
       'signInRetry',jsonb_build_object('lastCode','RATE_LIMITED',
         'source','contention','contentionSince',clock_timestamp()-interval '2 minutes',
         'queuePosition',1,'contentionAvailableAt',clock_timestamp(),'admittedAt',NULL))
     WHERE id=$1`,
    [ticketRun.taskIds[0]],
  );
  const admittedTicket = await allocate(ticketLease);
  const persisted = (
    await root.query(
      `SELECT result->'signInRetry' AS retry FROM jobs WHERE id=$1`,
      [ticketRun.taskIds[0]],
    )
  ).rows[0]?.retry;
  assert.equal(typeof persisted?.admittedAt, 'string');

  await finishSession(admittedTicket.sessionId, 'model_transient');
  await root.query(
    'UPDATE task_leases SET released_at=clock_timestamp() WHERE task_id=$1 AND fencing_token=$2',
    [ticketRun.taskIds[0], ticketLease.lease.fencingToken],
  );
  await root.query(
    `UPDATE jobs SET status='queued',worker_id=NULL,lease_until=NULL,
       available_at=clock_timestamp()-interval '5 seconds' WHERE id=$1`,
    [ticketRun.taskIds[0]],
  );
  const requeued = await coordinator.claim(
    scope('admitted-ticket-reclaim'),
    45,
  );
  assert.equal(requeued?.task.id, ticketRun.taskIds[0]);
  assert.ok(requeued.fencingToken > ticketLease.lease.fencingToken);

  const candidate = await allocate(candidateLease);
  assert.equal(candidate.taskId, candidateRun.taskIds[0]);
  assert.equal(await inFlight(), 3);
  await root.query(
    "UPDATE auth_execution_sessions SET status='ended',ended_at=clock_timestamp(),end_reason='model_transient' WHERE id=ANY($1::uuid[])",
    [[...holders.map((session) => session.sessionId), candidate.sessionId]],
  );
});

test('two concurrent admissions preserve both FIFO order and the known-good concurrency ceiling', async () => {
  await reset();
  await signedInBefore();
  const holderRun = await seedRun({ jobs: 1 });
  const candidatesRun = await seedRun({ jobs: 4 });
  const leases = await claimAll(5);
  const recentClaims = await root.query(
    `SELECT count(*)::int AS n FROM task_leases
     WHERE project_id=$1 AND task_id=ANY($2::uuid[])
       AND claimed_at>=clock_timestamp()-interval '30 seconds'`,
    [project.id, [holderRun.taskIds[0], ...candidatesRun.taskIds]],
  );
  assert.equal(recentClaims.rows[0].n, 5);
  const holder = await allocate(leases.get(holderRun.taskIds[0]));
  const ticketRun = await seedRun({ jobs: 1 });
  await root.query(
    `UPDATE jobs SET result=jsonb_build_object('signInRetry',jsonb_build_object(
       'lastCode','RATE_LIMITED','source','contention',
       'contentionSince',clock_timestamp()-interval '30 seconds',
       'queuePosition',1,'admittedAt',NULL)),
       available_at=clock_timestamp()-interval '5 seconds'
     WHERE id=$1`,
    [ticketRun.taskIds[0]],
  );

  const results = await Promise.allSettled(
    candidatesRun.taskIds.map((taskId) => allocate(leases.get(taskId))),
  );
  const winners = results.filter((result) => result.status === 'fulfilled');
  const refusals = results.filter(
    (result) =>
      result.status === 'rejected' && result.reason.code === 'RATE_LIMITED',
  );
  assert.equal(
    winners.length,
    1,
    'the earlier ticket keeps one of two free slots',
  );
  assert.equal(refusals.length, 3);
  assert.equal(await inFlight(), 2);
  const tickets = (
    await root.query(
      `SELECT result->'signInRetry' AS retry FROM jobs WHERE id=ANY($1::uuid[])`,
      [
        candidatesRun.taskIds.filter(
          (taskId, index) => results[index].status === 'rejected',
        ),
      ],
    )
  ).rows.map((row) => row.retry);
  assert.ok(tickets.every((ticket) => ticket.source === 'contention'));
  assert.equal(new Set(tickets.map((ticket) => ticket.queuePosition)).size, 3);
  assert.ok((await inFlight()) <= KNOWN_GOOD_SIGN_IN_CONCURRENCY);
  await root.query(
    "UPDATE auth_execution_sessions SET status='ended',ended_at=clock_timestamp(),end_reason='model_transient' WHERE project_id=$1 AND auth_profile_id=$2 AND status IN ('allocated','active')",
    [project.id, profile.id],
  );
});

test('sign-in contention older than 60 minutes is not requeued, so the worker reports it', async () => {
  await reset();
  const run = await seedRun({ jobs: 1 });
  const claimed = (await claimAll(1)).get(run.taskIds[0]);
  const { lease, scope: taskScope } = claimed;
  await root.query(
    `UPDATE jobs SET result=COALESCE(result,'{}'::jsonb)||jsonb_build_object(
       'signInRetry',jsonb_build_object('providerRetries',0,'lastCode','RATE_LIMITED',
         'source','contention','contentionSince',clock_timestamp()-interval '61 minutes',
         'queuePosition',1,'contentionAvailableAt',clock_timestamp()-interval '1 second',
         'admittedAt',NULL)) WHERE id=$1`,
    [run.taskIds[0]],
  );
  const proof = proofOf(lease);
  assert.equal(
    await deferTaskForSignInRetry(coordinator, taskScope, proof, {
      code: 'RATE_LIMITED',
    }),
    false,
    'expired waiting goes to the ordinary blocked report',
  );
  const job = (
    await root.query('SELECT status FROM jobs WHERE id=$1', [run.taskIds[0]])
  ).rows[0];
  assert.equal(job.status, 'running', 'the worker still owns the final report');
});

test('an expired contention ticket is refused as contention, not AUTH_FAILED, at the concurrency ceiling', async () => {
  await reset();
  await signedInBefore();
  const holdersRun = await seedRun({ jobs: 3 });
  const candidateRun = await seedRun({ jobs: 1 });
  const leases = await claimAll(4);
  const holders = [];
  for (const taskId of holdersRun.taskIds)
    holders.push(await allocate(leases.get(taskId)));
  const candidateLease = leases.get(candidateRun.taskIds[0]);
  const proof = proofOf(candidateLease.lease);
  await root.query(
    `UPDATE jobs SET result=COALESCE(result,'{}'::jsonb)||jsonb_build_object(
       'signInRetry',jsonb_build_object('providerRetries',0,'lastCode','RATE_LIMITED',
         'source','contention','contentionSince',clock_timestamp()-interval '61 minutes',
         'queuePosition',1,'contentionAvailableAt',clock_timestamp()-interval '1 second',
         'admittedAt',NULL)) WHERE id=$1`,
    [candidateRun.taskIds[0]],
  );
  await assert.rejects(
    coordinator.allocateAuthSession(candidateLease.scope, proof),
    { code: 'RATE_LIMITED' },
  );
  assert.equal(
    await deferTaskForSignInRetry(coordinator, candidateLease.scope, proof, {
      code: 'RATE_LIMITED',
    }),
    false,
  );
  assert.equal(await inFlight(), KNOWN_GOOD_SIGN_IN_CONCURRENCY);
  const currentFenceSessions = await root.query(
    `SELECT count(*)::int AS n FROM auth_execution_sessions
     WHERE project_id=$1 AND task_id=$2 AND fencing_token=$3`,
    [project.id, proof.taskId, proof.fencingToken],
  );
  assert.equal(currentFenceSessions.rows[0].n, 0);
  await root.query(
    "UPDATE auth_execution_sessions SET status='ended',ended_at=clock_timestamp(),end_reason='model_transient' WHERE id=ANY($1::uuid[])",
    [holders.map((session) => session.sessionId)],
  );
});

test('sign-in retry ignores submit_auth history from a prior fencing token after a requeue', async () => {
  await reset();
  const run = await seedRun({ jobs: 2 });
  const leases = await claimAll(2);
  const waiterTask = run.taskIds[0];
  const holderTask = run.taskIds[1];
  const oldWaiter = leases.get(waiterTask);
  const holder = leases.get(holderTask);
  const oldSession = await allocate(oldWaiter);
  const reservationId = randomUUID();
  await root.query(
    `INSERT INTO budget_reservations
       (id,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,charged,status)
     VALUES ($1,$2,$3,$4,$5,$6,'action','{}'::jsonb,'{}'::jsonb,'settled')`,
    [
      reservationId,
      project.id,
      run.runId,
      waiterTask,
      randomUUID(),
      oldWaiter.lease.fencingToken,
    ],
  );
  await root.query(
    `INSERT INTO action_intents
       (id,project_id,run_id,task_id,fencing_token,context_version,reservation_id,
        tool_call,outcome,auth_session_id,auth_epoch,execution_state)
     VALUES ($1,$2,$3,$4,$5,1,$6,$7,'succeeded',$8,$9,'completed')`,
    [
      randomUUID(),
      project.id,
      run.runId,
      waiterTask,
      oldWaiter.lease.fencingToken,
      reservationId,
      { name: 'submit_auth', args: { slot: 'submit' } },
      oldSession.sessionId,
      oldSession.authEpoch,
    ],
  );
  await coordinator.endAuthSession(
    oldWaiter.scope,
    proofOf(oldWaiter.lease),
    oldSession.sessionId,
    'failed',
  );
  await coordinator.tx(async (client) => {
    await coordinator.releaseSlots(client, project.id, waiterTask);
    await client.query(
      'UPDATE task_leases SET released_at=clock_timestamp() WHERE task_id=$1 AND fencing_token=$2 AND released_at IS NULL',
      [waiterTask, oldWaiter.lease.fencingToken],
    );
    await client.query(
      `UPDATE jobs SET status='queued',worker_id=NULL,lease_until=NULL,
         available_at=clock_timestamp()-interval '1 second'
       WHERE project_id=$1 AND id=$2`,
      [project.id, waiterTask],
    );
  });
  const holderSession = await allocate(holder);
  const current = await coordinator.claim(scope('fenced-contention-retry'), 45);
  assert.equal(current?.task.id, waiterTask);
  assert.ok(current.fencingToken > oldWaiter.lease.fencingToken);
  const proof = proofOf(current);
  await assert.rejects(
    coordinator.allocateAuthSession(scope('fenced-contention-retry'), proof),
    { code: 'RATE_LIMITED' },
  );
  assert.equal(
    await deferTaskForSignInRetry(
      coordinator,
      scope('fenced-contention-retry'),
      proof,
      { code: 'RATE_LIMITED' },
    ),
    true,
    'old-fence submit must not suppress current-fence pure contention retry',
  );
  const requeued = (
    await root.query(
      `SELECT status,result->'signInRetry' AS retry,
              extract(epoch FROM available_at-clock_timestamp()) AS wait
       FROM jobs WHERE id=$1`,
      [waiterTask],
    )
  ).rows[0];
  assert.equal(requeued.status, 'queued');
  assert.equal(requeued.retry.providerRetries, 0);
  assert.equal(typeof requeued.retry.contentionSince, 'string');
  assert.ok(
    requeued.wait > SIGN_IN_CONTENTION_RETRY_SECONDS - 5 &&
      requeued.wait <= SIGN_IN_CONTENTION_RETRY_SECONDS,
  );
  await coordinator.endAuthSession(
    holder.scope,
    proofOf(holder.lease),
    holderSession.sessionId,
    'interrupted',
  );
});

test('sign-in retry refuses an unresolved submit_auth from a prior fencing token', async () => {
  await reset();
  const run = await seedRun({ jobs: 2 });
  const leases = await claimAll(2);
  const waiterTask = run.taskIds[0];
  const holderTask = run.taskIds[1];
  const oldWaiter = leases.get(waiterTask);
  const holder = leases.get(holderTask);
  const oldSession = await allocate(oldWaiter);
  const reservationId = randomUUID();
  const intentId = randomUUID();
  await root.query(
    `INSERT INTO budget_reservations
       (id,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,status)
     VALUES ($1,$2,$3,$4,$5,$6,'action','{}'::jsonb,'reserved')`,
    [
      reservationId,
      project.id,
      run.runId,
      waiterTask,
      randomUUID(),
      oldWaiter.lease.fencingToken,
    ],
  );
  await root.query(
    `INSERT INTO action_intents
       (id,project_id,run_id,task_id,fencing_token,context_version,reservation_id,
        tool_call,outcome,auth_session_id,auth_epoch,execution_state)
     VALUES ($1,$2,$3,$4,$5,1,$6,$7,'pending',$8,$9,'started')`,
    [
      intentId,
      project.id,
      run.runId,
      waiterTask,
      oldWaiter.lease.fencingToken,
      reservationId,
      { name: 'submit_auth', args: { slot: 'submit' } },
      oldSession.sessionId,
      oldSession.authEpoch,
    ],
  );
  await coordinator.endAuthSession(
    oldWaiter.scope,
    proofOf(oldWaiter.lease),
    oldSession.sessionId,
    'failed',
  );
  assert.equal(
    (
      await root.query('SELECT outcome FROM action_intents WHERE id=$1', [
        intentId,
      ])
    ).rows[0].outcome,
    'unknown',
  );
  await coordinator.tx(async (client) => {
    await coordinator.releaseSlots(client, project.id, waiterTask);
    await client.query(
      'UPDATE task_leases SET released_at=clock_timestamp() WHERE task_id=$1 AND fencing_token=$2 AND released_at IS NULL',
      [waiterTask, oldWaiter.lease.fencingToken],
    );
    await client.query(
      `UPDATE jobs SET status='queued',worker_id=NULL,lease_until=NULL,
         available_at=clock_timestamp()-interval '1 second'
       WHERE project_id=$1 AND id=$2`,
      [project.id, waiterTask],
    );
  });
  const holderSession = await allocate(holder);
  const reclaimed = await coordinator.claim(
    scope('unknown-submit-contention'),
    45,
  );
  assert.equal(reclaimed?.task.id, waiterTask);
  assert.ok(reclaimed.fencingToken > oldWaiter.lease.fencingToken);
  const proof = proofOf(reclaimed);
  await assert.rejects(
    coordinator.allocateAuthSession(scope('unknown-submit-contention'), proof),
    { code: 'RATE_LIMITED' },
  );
  assert.equal(
    await deferTaskForSignInRetry(
      coordinator,
      scope('unknown-submit-contention'),
      proof,
      { code: 'RATE_LIMITED' },
    ),
    false,
    'unknown submit outcome is never retried across fencing tokens',
  );
  assert.equal(
    (await root.query('SELECT status FROM jobs WHERE id=$1', [waiterTask]))
      .rows[0].status,
    'running',
  );
  await coordinator.endAuthSession(
    holder.scope,
    proofOf(holder.lease),
    holderSession.sessionId,
    'interrupted',
  );
});

test('reproducer is admitted to pure sign-in contention backoff without spending provider or reproduction retries', async () => {
  await reset();
  const holderRun = await seedRun({ jobs: 1 });
  const reproducerRun = await seedRun({ jobs: 1 });
  const reproducerTask = reproducerRun.taskIds[0];
  await root.query(
    `UPDATE jobs SET role='reproducer',
       document=document||jsonb_build_object('role','reproducer','summary','reproduce')
     WHERE id=$1`,
    [reproducerTask],
  );
  const leases = await claimAll(2);
  const holder = leases.get(holderRun.taskIds[0]);
  const reproducer = leases.get(reproducerTask);
  const held = await allocate(holder);
  await assert.rejects(allocate(reproducer), { code: 'RATE_LIMITED' });
  assert.equal(
    await deferTaskForSignInRetry(
      coordinator,
      reproducer.scope,
      proofOf(reproducer.lease),
      { code: 'RATE_LIMITED' },
    ),
    true,
  );
  const result = (
    await root.query(
      `SELECT attempt,status,result->'signInRetry' AS retry,
              extract(epoch FROM available_at-clock_timestamp()) AS wait
       FROM jobs WHERE id=$1`,
      [reproducerTask],
    )
  ).rows[0];
  assert.equal(result.attempt, reproducer.lease.task.attempt);
  assert.equal(result.status, 'queued');
  assert.equal(result.retry.providerRetries, 0);
  assert.equal(typeof result.retry.contentionSince, 'string');
  assert.ok(
    result.wait > SIGN_IN_CONTENTION_RETRY_SECONDS - 5 &&
      result.wait <= SIGN_IN_CONTENTION_RETRY_SECONDS,
  );
  await coordinator.endAuthSession(
    holder.scope,
    proofOf(holder.lease),
    held.sessionId,
    'interrupted',
  );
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

/** Queues every allocation on the account (the profile row or the admission
 * lock the first one holds), releases them together,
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
            `SELECT count(*) AS n FROM pg_stat_activity
             WHERE wait_event_type='Lock'
               AND (query LIKE '%FOR SHARE OF p%'
                 OR query LIKE '%pg_advisory_xact_lock%')`,
          )
        ).rows[0].n,
      );
    }
    assert.equal(
      waiting,
      entries.length,
      'every allocation waits on the account',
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
  // The other refused task holds a live ticket; take it out of the queue.
  await root.query("UPDATE jobs SET status='cancelled' WHERE id=$1", [
    lost[0].lease.task.id,
  ]);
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

// --- Independent review (rv-reuse): shared_state end-to-end, races and fail-safe bounds ---
const rvSnapshot = (snapshotId) => ({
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
});

/** Work, then a verified agent sign-in up to the passed success gate. */
async function rvSignIn(lease, s) {
  const proof = proofOf(lease);
  const work = await coordinator.work(s, proof);
  const allocated = await coordinator.allocateAuthSession(s, proof);
  const { activationTicket } = await coordinator.issueAuthActivationTicket(
    s,
    proof,
    allocated.sessionId,
  );
  await coordinator.activateAuthSession(
    s,
    proof,
    allocated.sessionId,
    activationTicket,
  );
  const snapshotId = randomUUID();
  await coordinator.recordAuthObservation(
    s,
    proof,
    allocated.sessionId,
    rvSnapshot(snapshotId),
  );
  const gate = await coordinator.recordAuthCriterion(
    s,
    proof,
    allocated.sessionId,
    {
      criterionId: 'agent_login_completed',
      result: 'passed',
      reason: 'Login succeeded',
      evidenceRefs: [snapshotId],
    },
    snapshotId,
  );
  return { proof, work, allocated, gate };
}

async function rvCapture(s, signedIn, state = { cookies: [], origins: [] }) {
  const { proof, allocated, gate } = signedIn;
  const issued = await coordinator.issueCaptureGrant(
    s,
    proof,
    allocated.sessionId,
    gate.gateId,
  );
  await coordinator.beginAuthCapture(
    s,
    proof,
    allocated.sessionId,
    issued.grant.grantId,
    issued.captureTicket,
  );
  return coordinator.captureAndFinishSharedAuthState(
    s,
    proof,
    allocated.sessionId,
    issued.grant.grantId,
    issued.captureTicket,
    state,
  );
}

async function rvImport(s, proof, stateId) {
  const importer = await coordinator.allocateAuthImporterSession(
    s,
    proof,
    stateId,
  );
  const ticket = await coordinator.issueAuthActivationTicket(
    s,
    proof,
    importer.sessionId,
  );
  await coordinator.activateAuthSession(
    s,
    proof,
    importer.sessionId,
    ticket.activationTicket,
  );
  const permit = await coordinator.grantAuthImport(
    s,
    proof,
    importer.sessionId,
  );
  await coordinator.prepareAuthImport(
    s,
    proof,
    importer.sessionId,
    permit.grantId,
  );
  const receipt = await coordinator.beginAuthImport(
    s,
    proof,
    importer.sessionId,
    permit.grantId,
  );
  await coordinator.recordAuthImport(
    s,
    proof,
    importer.sessionId,
    permit.grantId,
    receipt,
    { status: 'succeeded' },
  );
  return importer;
}

const rvObserve = (s, proof) =>
  coordinator.grantAction(s, proof, { name: 'observe', args: {} });

/** Releases a running job the way a requeue does, ready to claim now. */
async function rvRequeue(taskId) {
  await root.query(
    'UPDATE task_leases SET released_at=clock_timestamp() WHERE task_id=$1 AND released_at IS NULL',
    [taskId],
  );
  await root.query(
    "UPDATE jobs SET status='queued',worker_id=NULL,lease_until=NULL,available_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [taskId],
  );
}

const rvAvailable = (taskId, ready) =>
  root.query(
    ready
      ? "UPDATE jobs SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1"
      : "UPDATE jobs SET available_at=clock_timestamp()+interval '1 hour' WHERE id=$1",
    [taskId],
  );

async function rvClaim(name, taskId) {
  const s = scope(name);
  for (let i = 0; i < 20; i += 1) {
    const lease = await coordinator.claim(s, 45);
    if (lease) {
      if (taskId) assert.equal(lease.task.id, taskId, name);
      return { lease, s, proof: proofOf(lease) };
    }
    await sleep(50);
  }
  throw new Error('nothing to claim for ' + name);
}

/** Leader signs in and publishes; returns its handles and the state ref. */
async function rvPublish(seeded, name = 'rv-leader') {
  const leader = await rvClaim(name, seeded.taskIds[0]);
  const signedIn = await rvSignIn(leader.lease, leader.s);
  assert.equal(signedIn.work.captureSharedState, true);
  const captured = await rvCapture(leader.s, signedIn);
  return { ...leader, signedIn, captured };
}

test('rv: a shared_state importer child can act after importing, without its own sign-in', async () => {
  await reset();
  const seeded = await seedRun({ jobs: 2 });
  const leader = await rvPublish(seeded, 'rv-a-leader');
  assert.equal((await rvObserve(leader.s, leader.proof)).call.name, 'observe');
  const child = await rvClaim('rv-a-importer', seeded.taskIds[1]);
  const work = await coordinator.work(child.s, child.proof);
  assert.equal(work.authStateId, leader.captured.authStateId);
  assert.equal(work.signIn, undefined);
  await rvImport(child.s, child.proof, leader.captured.authStateId);
  const grant = await rvObserve(child.s, child.proof);
  assert.equal(grant.call.name, 'observe');
  const sessions = (
    await root.query(
      'SELECT purpose,count(*)::int AS n FROM auth_execution_sessions WHERE project_id=$1 AND run_id=$2 GROUP BY purpose ORDER BY purpose',
      [project.id, seeded.runId],
    )
  ).rows;
  assert.deepEqual(sessions, [
    { purpose: 'importer', n: 1 },
    { purpose: 'initializer', n: 1 },
  ]);
});

test('rv: a re-leased creator task keeps its published state importable and is not re-elected', async () => {
  await reset();
  const seeded = await seedRun({ jobs: 2 });
  await rvAvailable(seeded.taskIds[1], false);
  const leader = await rvPublish(seeded, 'rv-b-leader');
  await rvRequeue(leader.lease.task.id);
  const again = await rvClaim('rv-b-leader-2', leader.lease.task.id);
  await rvAvailable(seeded.taskIds[1], true);
  assert.equal(again.lease.fencingToken, leader.lease.fencingToken + 1);
  const work = await coordinator.work(again.s, again.proof);
  assert.equal(work.captureSharedState, undefined);
  assert.equal(work.authStateId, leader.captured.authStateId);
  const child = await rvClaim('rv-b-importer', seeded.taskIds[1]);
  const childWork = await coordinator.work(child.s, child.proof);
  assert.equal(childWork.authStateId, leader.captured.authStateId);
  await rvImport(child.s, child.proof, leader.captured.authStateId);
});

test('rv: one importer invalidating the state does not fence the self-signed-in leader', async () => {
  await reset();
  const seeded = await seedRun({ jobs: 2 });
  const leader = await rvPublish(seeded, 'rv-c-leader');
  const child = await rvClaim('rv-c-importer', seeded.taskIds[1]);
  await coordinator.work(child.s, child.proof);
  const importer = await rvImport(
    child.s,
    child.proof,
    leader.captured.authStateId,
  );
  assert.equal(
    await deferTaskForInvalidImportedAuth(coordinator, child.s, child.proof, {
      sessionId: importer.sessionId,
      authStateId: leader.captured.authStateId,
      reason: 'login_redirect',
    }),
    true,
  );
  assert.equal((await rvObserve(leader.s, leader.proof)).call.name, 'observe');
});

test('rv: three children racing Work elect exactly one leader; followers release lease and slot', async () => {
  await reset();
  const seeded = await seedRun({ jobs: 3 });
  const leases = await claimAll(3);
  const results = await Promise.all(
    [...leases.values()].map(({ lease, scope: s }) =>
      coordinator.work(s, proofOf(lease)),
    ),
  );
  assert.equal(results.filter((w) => w.captureSharedState === true).length, 1);
  assert.equal(results.filter((w) => w.deferredAuthState === true).length, 2);
  const rows = (
    await root.query(
      `SELECT j.status,
              (SELECT count(*)::int FROM task_leases l WHERE l.task_id=j.id AND l.released_at IS NULL) AS live_leases,
              (SELECT count(*)::int FROM budget_reservations b WHERE b.task_id=j.id AND b.kind='concurrency' AND b.status='reserved') AS slots,
              j.result->>'sharedAuthStateWaitCount' AS waits
       FROM jobs j WHERE j.project_id=$1 AND j.run_id=$2 ORDER BY j.status`,
      [project.id, seeded.runId],
    )
  ).rows;
  assert.deepEqual(
    rows.map((r) => [r.status, r.live_leases, r.slots, r.waits]),
    [
      ['queued', 0, 0, '1'],
      ['queued', 0, 0, '1'],
      ['running', 1, 1, null],
    ],
  );
});

test('rv: an expired leader hands leadership to a follower; the old fence cannot capture', async () => {
  await reset();
  const seeded = await seedRun({ jobs: 2 });
  const leader = await rvClaim('rv-e-leader', seeded.taskIds[0]);
  const leaderWork = await coordinator.work(leader.s, leader.proof);
  assert.equal(leaderWork.captureSharedState, true);
  const follower = await rvClaim('rv-e-follower', seeded.taskIds[1]);
  const deferred = await coordinator.work(follower.s, follower.proof);
  assert.equal(deferred.deferredAuthState, true);
  await root.query(
    "UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
    [leader.lease.task.id],
  );
  await root.query(
    "UPDATE task_leases SET lease_until=clock_timestamp()-interval '1 second' WHERE task_id=$1",
    [leader.lease.task.id],
  );
  await root.query(
    "UPDATE jobs SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [follower.lease.task.id],
  );
  const again = await rvClaim('rv-e-follower-2', follower.lease.task.id);
  const takeover = await coordinator.work(again.s, again.proof);
  assert.equal(takeover.captureSharedState, true);
  await assert.rejects(
    coordinator.allocateAuthSession(leader.s, leader.proof),
    (e) => ['LEASE_EXPIRED', 'SCOPE_CHANGED'].includes(e.code),
  );
});

test('rv: a follower stops waiting after the bounded number of requeues', async () => {
  await reset();
  const seeded = await seedRun({ jobs: 2 });
  const leader = await rvClaim('rv-f-leader', seeded.taskIds[0]);
  assert.equal(
    (await coordinator.work(leader.s, leader.proof)).captureSharedState,
    true,
  );
  await root.query(
    "UPDATE jobs SET result=COALESCE(result,'{}'::jsonb)||'{\"sharedAuthStateWaitCount\":40}'::jsonb WHERE id=$1",
    [seeded.taskIds[1]],
  );
  const follower = await rvClaim('rv-f-follower', seeded.taskIds[1]);
  const work = await coordinator.work(follower.s, follower.proof);
  assert.equal(work.authStateWaitExpired, true);
  assert.equal(
    (
      await root.query('SELECT status FROM jobs WHERE id=$1', [
        seeded.taskIds[1],
      ])
    ).rows[0].status,
    'running',
  );
});

test('rv: a sibling importer of an already invalidated state is requeued, not blocked', async () => {
  await reset();
  const seeded = await seedRun({ jobs: 3 });
  const leader = await rvPublish(seeded, 'rv-g-leader');
  const a = await rvClaim('rv-g-a', seeded.taskIds[1]);
  const b = await rvClaim('rv-g-b', seeded.taskIds[2]);
  await coordinator.work(a.s, a.proof);
  await coordinator.work(b.s, b.proof);
  const ia = await rvImport(a.s, a.proof, leader.captured.authStateId);
  const ib = await rvImport(b.s, b.proof, leader.captured.authStateId);
  assert.equal(
    await deferTaskForInvalidImportedAuth(coordinator, a.s, a.proof, {
      sessionId: ia.sessionId,
      authStateId: leader.captured.authStateId,
      reason: 'login_redirect',
    }),
    true,
  );
  assert.equal(
    await deferTaskForInvalidImportedAuth(coordinator, b.s, b.proof, {
      sessionId: ib.sessionId,
      authStateId: leader.captured.authStateId,
      reason: 'login_redirect',
    }),
    true,
  );
  const scopeRow = (
    await root.query(
      'SELECT auth_epoch FROM run_auth_scopes WHERE project_id=$1 AND run_id=$2',
      [project.id, seeded.runId],
    )
  ).rows[0];
  assert.equal(
    scopeRow.auth_epoch,
    leader.signedIn.allocated.authEpoch + 1,
    'the second importer does not bump the epoch again',
  );
  assert.deepEqual(
    (
      await root.query(
        'SELECT status FROM jobs WHERE id=ANY($1::uuid[]) ORDER BY id',
        [[seeded.taskIds[1], seeded.taskIds[2]]],
      )
    ).rows.map((r) => r.status),
    ['queued', 'queued'],
  );
});

test('rv: a capture failure falls back to the leader task-local sign-in and stops followers waiting', async () => {
  await reset();
  const seeded = await seedRun({ jobs: 2 });
  const leader = await rvClaim('rv-h-leader', seeded.taskIds[0]);
  const signedIn = await rvSignIn(leader.lease, leader.s);
  assert.equal(signedIn.work.captureSharedState, true);
  await assert.rejects(
    rvCapture(leader.s, signedIn, {
      cookies: [
        { name: 'sid', value: 'x', domain: 'other.breaker.test', path: '/' },
      ],
      origins: [],
    }),
  );
  await coordinator.endAuthSession(
    leader.s,
    leader.proof,
    signedIn.allocated.sessionId,
    'signed_in',
  );
  assert.equal((await rvObserve(leader.s, leader.proof)).call.name, 'observe');
  const child = await rvClaim('rv-h-child', seeded.taskIds[1]);
  const work = await coordinator.work(child.s, child.proof);
  assert.equal(work.deferredAuthState, undefined);
  assert.equal(work.signIn, true);
  assert.equal(work.captureSharedState, undefined);
  assert.equal(work.authStateId, null);
});

test('rv: after the first state and one recapture are both rejected the run stops reusing state', async () => {
  await reset();
  const seeded = await seedRun({ jobs: 4 });
  await rvAvailable(seeded.taskIds[3], false);
  const first = await rvPublish(seeded, 'rv-i-leader');
  // Child 1 imports, is redirected to login, invalidates: one recapture allowed.
  const c1 = await rvClaim('rv-i-c1', seeded.taskIds[1]);
  await coordinator.work(c1.s, c1.proof);
  const i1 = await rvImport(c1.s, c1.proof, first.captured.authStateId);
  assert.equal(
    await deferTaskForInvalidImportedAuth(coordinator, c1.s, c1.proof, {
      sessionId: i1.sessionId,
      authStateId: first.captured.authStateId,
      reason: 'login_redirect',
    }),
    true,
  );
  // Child 2 is the recapture leader of the new epoch.
  const c2 = await rvClaim('rv-i-c2', seeded.taskIds[2]);
  const s2 = await rvSignIn(c2.lease, c2.s);
  assert.equal(s2.work.captureSharedState, true);
  const second = await rvCapture(c2.s, s2);
  // Child 1 (already retried once) does not import a state again.
  await root.query(
    "UPDATE jobs SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [seeded.taskIds[1]],
  );
  const c1b = await rvClaim('rv-i-c1b', seeded.taskIds[1]);
  const c1Work = await coordinator.work(c1b.s, c1b.proof);
  assert.equal(c1Work.authStateId, null);
  assert.equal(c1Work.signIn, true);
  assert.equal(c1Work.captureSharedState, undefined);
  // Its task-local sign-in is in flight while the recapture is rejected.
  const c1Session = await coordinator.allocateAuthSession(c1b.s, c1b.proof);
  const c1Ticket = await coordinator.issueAuthActivationTicket(
    c1b.s,
    c1b.proof,
    c1Session.sessionId,
  );
  await coordinator.activateAuthSession(
    c1b.s,
    c1b.proof,
    c1Session.sessionId,
    c1Ticket.activationTicket,
  );
  // Child 3 imports the recaptured state and is rejected again.
  await rvAvailable(seeded.taskIds[3], true);
  const c3 = await rvClaim('rv-i-c3', seeded.taskIds[3]);
  const c3Work = await coordinator.work(c3.s, c3.proof);
  assert.equal(c3Work.authStateId, second.authStateId);
  const i3 = await rvImport(c3.s, c3.proof, second.authStateId);
  assert.equal(
    await deferTaskForInvalidImportedAuth(coordinator, c3.s, c3.proof, {
      sessionId: i3.sessionId,
      authStateId: second.authStateId,
      reason: 'http_unauthorized',
    }),
    true,
  );
  assert.equal(
    (
      await root.query(
        'SELECT auth_epoch FROM run_auth_scopes WHERE project_id=$1 AND run_id=$2',
        [project.id, seeded.runId],
      )
    ).rows[0].auth_epoch,
    first.signedIn.allocated.authEpoch + 1,
    'the last allowed rejection keeps the epoch',
  );
  // The in-flight task-local sign-in still completes and acts.
  const c1Snapshot = randomUUID();
  await coordinator.recordAuthObservation(
    c1b.s,
    c1b.proof,
    c1Session.sessionId,
    rvSnapshot(c1Snapshot),
  );
  await coordinator.recordAuthCriterion(
    c1b.s,
    c1b.proof,
    c1Session.sessionId,
    {
      criterionId: 'agent_login_completed',
      result: 'passed',
      reason: 'Login succeeded',
      evidenceRefs: [c1Snapshot],
    },
    c1Snapshot,
  );
  await coordinator.endAuthSession(
    c1b.s,
    c1b.proof,
    c1Session.sessionId,
    'signed_in',
  );
  assert.equal((await rvObserve(c1b.s, c1b.proof)).call.name, 'observe');
  await root.query(
    "UPDATE jobs SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [seeded.taskIds[3]],
  );
  const c3b = await rvClaim('rv-i-c3b', seeded.taskIds[3]);
  const c3bWork = await coordinator.work(c3b.s, c3b.proof);
  assert.equal(c3bWork.captureSharedState, undefined, 'no third capture');
  assert.equal(c3bWork.deferredAuthState, undefined);
  assert.equal(c3bWork.signIn, true);
  assert.equal(c3bWork.authStateId, null);
  const revoked = (
    await root.query(
      "SELECT count(*)::int AS n FROM run_auth_states WHERE project_id=$1 AND run_id=$2 AND status='revoked'",
      [project.id, seeded.runId],
    )
  ).rows[0].n;
  assert.equal(revoked, 2);
});
