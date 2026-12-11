// P30 P1-1 PostgreSQL 18 integration tests:
//   1. Migration 059 indexes verified via real EXPLAIN (FORMAT JSON) under forced
//      RLS with populated tables + ANALYZE (no Seq Scan on audit_log,
//      action_intents, or steps).
//   2. Heartbeat Phase 1 renewal succeeds while Phase 2 hits real PG 55P03
//      lock_timeout (another connection holds runs FOR UPDATE) -> returns real
//      extended leaseUntil with validationDeferred=true instead of aborting.
//   3. Real lease loss (expired, wrong fencing token, interrupted/released job,
//      cancelled run, bumped context_version) still fails strictly / requests
//      cancellation without weakening fencing safety.
//   4. pulseActiveTime migrates legacy audit_log active.sample once onto
//      run_budgets.active_sample and stops appending active.sample to audit_log.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import {
  AccountsRepository,
  Database,
  ProjectRepository,
  StorageError,
  isTransientDatabaseError,
  mapDatabaseError,
  migrate,
  pulseActiveTime,
  runDTO,
} from '@localqa/storage';
import { Coordinator, RuntimeClient } from '../dist/index.js';

const pg = createRequire(
  new URL('../../storage/package.json', import.meta.url),
)('pg');

const connection =
  process.env.LOCALQA_TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!connection)
  throw new Error('LOCALQA_TEST_DATABASE_URL or DATABASE_URL is required');

const example = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/report.sample.json', import.meta.url),
    'utf8',
  ),
).run.effectiveConfig;

const limits = {
  ...example.budget,
  concurrency: 4,
  maxActiveSeconds: 3600,
  maxModelCalls: 100,
  maxTotalTokens: 10000000,
};
const EMPTY_USED = {
  activeSeconds: 0,
  actions: 0,
  modelCalls: 0,
  reproductions: 0,
  totalTokens: 0,
};

let db;
let root;
let admin;
let project;
let profileId;
let coordinator;

const proofOf = (lease) => ({
  taskId: lease.task.id,
  fencingToken: lease.fencingToken,
  leaseToken: lease.leaseToken,
  contextVersion: lease.contextVersion,
});

function collectPlanNodes(plan, out = []) {
  if (!plan || typeof plan !== 'object') return out;
  out.push(plan);
  if (Array.isArray(plan.Plans)) {
    for (const child of plan.Plans) collectPlanNodes(child, out);
  }
  return out;
}

function assertIndexedPlan(
  planJson,
  relationNames,
  requiredIndexes,
  label,
  { anyOfIndexes = [] } = {},
) {
  const rootPlan = planJson?.[0]?.Plan;
  assert.ok(rootPlan, `${label}: missing EXPLAIN root plan`);
  const nodes = collectPlanNodes(rootPlan);
  for (const relation of relationNames) {
    const seqScans = nodes.filter(
      (node) =>
        node['Node Type'] === 'Seq Scan' && node['Relation Name'] === relation,
    );
    assert.equal(
      seqScans.length,
      0,
      `${label}: unexpected Seq Scan on ${relation}; plan=${JSON.stringify(rootPlan)}`,
    );
  }
  const usedIndexes = new Set(
    nodes
      .map((node) => node['Index Name'])
      .filter((name) => typeof name === 'string'),
  );
  for (const indexName of requiredIndexes) {
    assert.ok(
      usedIndexes.has(indexName),
      `${label}: expected index ${indexName} to be used; got [${[...usedIndexes].join(', ')}]`,
    );
  }
  if (anyOfIndexes.length > 0) {
    assert.ok(
      anyOfIndexes.some((indexName) => usedIndexes.has(indexName)),
      `${label}: expected at least one of [${anyOfIndexes.join(', ')}]; got [${[...usedIndexes].join(', ')}]`,
    );
  }
}

async function seedProfile(name) {
  const id = randomUUID();
  const doc = {
    id,
    version: 1,
    name,
    endpoint: `https://${name}.p30.test/v1`,
    configuredModelId: `${name}-model`,
    adapter: 'openai_compatible',
    dataBoundary: 'external',
    capabilities: {
      structuredOutput: true,
      nativeTools: true,
      imageInput: false,
    },
    responseFormat: 'json_object',
    status: 'ready',
  };
  await root.query('BEGIN');
  await root.query("SET LOCAL session_replication_role = 'replica'");
  await root.query('INSERT INTO model_profiles(id,version) VALUES ($1,1)', [
    id,
  ]);
  await root.query(
    'INSERT INTO model_profile_versions(profile_id,version,document) VALUES ($1,1,$2)',
    [id, doc],
  );
  await root.query(
    'INSERT INTO model_profile_grants(project_id,profile_id) VALUES ($1,$2)',
    [project.id, id],
  );
  await root.query('COMMIT');
  return id;
}

async function seedRun({
  status = 'running',
  phase = 'execute',
  role = 'executor',
  summary = 'execute',
  jobs = 1,
  maxActiveSeconds = limits.maxActiveSeconds,
} = {}) {
  const runId = randomUUID();
  const runLimits = { ...limits, maxActiveSeconds };
  const models = Object.fromEntries(
    ['coordinator', 'explorer', 'executor', 'reproducer', 'assertion'].map(
      (binding) => [binding, { profileId, version: 1 }],
    ),
  );
  await root.query(
    `INSERT INTO runs (id, project_id, creator_id, display_url, status,
     phase, completion, termination_reason, context_version, version,
     effective_config, budget_used)
     VALUES ($1,$2,$3,'https://fixture.p30.test/',$4,$5,'none',NULL,1,1,$6,$7)`,
    [
      runId,
      project.id,
      admin.userId,
      status,
      phase,
      {
        ...example,
        allowedOrigins: ['https://fixture.p30.test'],
        budget: runLimits,
        models,
        environmentVersion: null,
        authProfileVersion: null,
      },
      EMPTY_USED,
    ],
  );
  await root.query(
    'INSERT INTO run_budgets (project_id,run_id,limits,used) VALUES ($1,$2,$3,$4)',
    [project.id, runId, runLimits, EMPTY_USED],
  );
  const taskIds = [];
  for (let i = 0; i < jobs; i += 1) {
    const taskId = randomUUID();
    taskIds.push(taskId);
    await root.query(
      `INSERT INTO jobs (id,project_id,run_id,case_id,unique_key,role,status,attempt,document,available_at)
       VALUES ($1,$2,$3,NULL,$4,$5,'queued',1,$6,clock_timestamp() - interval '1 second')`,
      [
        taskId,
        project.id,
        runId,
        `p30:${runId}:${i}`,
        role,
        {
          id: taskId,
          runId,
          role,
          caseId: null,
          status: 'queued',
          attempt: 1,
          summary,
          elapsedSeconds: 0,
        },
      ],
    );
  }
  return { runId, taskIds };
}

async function seedActiveAuthSession({ runId, taskId, scope, proof }) {
  const authProfileId = randomUUID();
  const sessionId = randomUUID();
  await root.query('BEGIN');
  await root.query("SET LOCAL session_replication_role = 'replica'");
  await root.query(
    'INSERT INTO auth_profiles(id,project_id,version,revoked) VALUES($1,$2,1,false)',
    [authProfileId, project.id],
  );
  await root.query(
    'INSERT INTO auth_profile_versions(project_id,auth_profile_id,version,document) VALUES($1,$2,1,$3)',
    [project.id, authProfileId, {}],
  );
  await root.query(
    `INSERT INTO run_auth_scopes(project_id,run_id,auth_profile_id,auth_profile_version,context_version,auth_epoch,status)
     VALUES($1,$2,$3,1,$4,1,'granted')`,
    [project.id, runId, authProfileId, proof.contextVersion],
  );
  await root.query(
    `INSERT INTO auth_execution_sessions(
       id,project_id,run_id,task_id,worker_id,fencing_token,context_version,
       context_id,auth_profile_id,auth_profile_version,auth_epoch,purpose,status,
       activated_at,expires_at
     ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,1,1,'initializer','active',
              clock_timestamp()-interval '10 seconds',clock_timestamp()+interval '24 seconds')`,
    [
      sessionId,
      project.id,
      runId,
      taskId,
      scope.workerId,
      proof.fencingToken,
      proof.contextVersion,
      randomUUID(),
      authProfileId,
    ],
  );
  await root.query('COMMIT');
  return sessionId;
}

async function closeActiveRuns() {
  await root.query(
    "UPDATE jobs SET status='cancelled',lease_until=NULL WHERE project_id=$1 AND status IN ('queued','running')",
    [project.id],
  );
  await root.query(
    "UPDATE runs SET status='completed',phase='finalize',termination_reason='normal',version=version+1,updated_at=clock_timestamp() WHERE project_id=$1 AND status NOT IN ('completed','cancelled','failed')",
    [project.id],
  );
}

before(async () => {
  await migrate(connection);
  db = new Database(connection, { poolMax: 8 });
  root = new pg.Client({ connectionString: connection });
  await root.connect();
  const user = await new AccountsRepository(db).bootstrap({
    email: 'p30-pg-admin@fixture.test',
    displayName: 'P30 PG fixture',
    password: randomBytes(24).toString('hex'),
  });
  admin = { userId: user.id };
  project = await new ProjectRepository(db).create(admin, {
    name: 'P30 heartbeat lock resilience fixture',
  });
  profileId = await seedProfile('p30-primary');
  coordinator = new Coordinator({
    db,
    vault: {},
    serviceActor: admin,
    platformSlots: 8,
    projectSlots: 8,
  });
});

after(async () => {
  await root?.end();
  await db?.close();
});

test('1. migration 059 applies cleanly and EXPLAIN confirms index usage (no Seq Scan) on audit_log, action_intents, and steps', async () => {
  const migrations = (
    await root.query('SELECT name FROM storage_migrations ORDER BY name')
  ).rows.map((r) => r.name);
  assert.ok(
    migrations.includes('059_audit_log_indexes_and_active_sample.sql'),
    '059 migration must be applied',
  );

  const indexes = (
    await root.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname='public'
         AND indexname IN (
           'audit_log_project_object_action_created',
           'action_intents_unknown_outcome',
           'steps_running_by_run'
         )`,
    )
  ).rows.map((r) => r.indexname);
  assert.equal(indexes.length, 3);

  const seeded = await seedRun({
    status: 'completed',
    phase: 'finalize',
    jobs: 1,
  });
  const targetRunId = seeded.runId;
  const targetTaskId = seeded.taskIds[0];

  // Seed 2,000 audit_log rows spread across 40 object IDs so the planner
  // genuinely evaluates index selectivity vs Seq Scan.
  const noiseObjectIds = Array.from({ length: 39 }, () => randomUUID());
  const allObjectIds = [targetRunId, ...noiseObjectIds];
  await root.query(
    `INSERT INTO audit_log(project_id, actor_id, action, object_id, result, redacted_summary, created_at)
     SELECT
       $1::uuid,
       $2::uuid,
       CASE WHEN gs % 25 = 0 THEN 'reproduction.grace' ELSE 'active.sample' END,
       ($3::uuid[])[(gs % 40) + 1],
       'ok',
       jsonb_build_object('sampleAt', 1700000000000::bigint + gs, 'active', true, 'carry', 0),
       clock_timestamp() - ((2000 - gs) * interval '1 second')
     FROM generate_series(1, 2000) AS gs`,
    [project.id, admin.userId, allObjectIds],
  );

  // Seed 600 action_intents + steps on the seeded run/task, with only 2
  // unknown/running rows (matching production partial-index selectivity).
  await root.query(
    `WITH series AS (
       SELECT gs,
              gen_random_uuid() AS res_id,
              gen_random_uuid() AS req_id,
              gen_random_uuid() AS intent_id,
              gen_random_uuid() AS step_id,
              CASE WHEN gs <= 2 THEN 'unknown' ELSE 'succeeded' END AS outcome,
              CASE WHEN gs <= 2 THEN 'running' ELSE 'succeeded' END AS step_status
       FROM generate_series(1, 600) AS gs
     ),
     ins_res AS (
       INSERT INTO budget_reservations(id, project_id, run_id, task_id, request_id, fencing_token, kind, reserved, charged, status)
       SELECT res_id, $1, $2, $3, req_id, 1, 'action', '{"actions":1}'::jsonb, '{"actions":1}'::jsonb, 'settled'
       FROM series
     ),
     ins_intents AS (
       INSERT INTO action_intents(id, project_id, run_id, task_id, fencing_token, context_version, reservation_id, tool_call, outcome)
       SELECT intent_id, $1, $2, $3, 1, 1, res_id, '{"name":"observe","args":{}}'::jsonb, outcome
       FROM series
     )
     INSERT INTO steps(id, project_id, run_id, task_id, case_id, action_id, seq, document)
     SELECT step_id, $1, $2, $3, NULL, intent_id, gs,
            jsonb_build_object('id', step_id::text, 'seq', gs, 'status', step_status)
     FROM series`,
    [project.id, targetRunId, targetTaskId],
  );

  await root.query('ANALYZE audit_log');
  await root.query('ANALYZE action_intents');
  await root.query('ANALYZE steps');
  await root.query('ANALYZE runs');

  // Verify EXPLAIN under the real localqa_app admin role + forced RLS.
  await db.actor(admin, async (client) => {
    const activeSampleExplain = (
      await client.query(
        `EXPLAIN (FORMAT JSON)
         SELECT redacted_summary FROM audit_log
         WHERE project_id=$1 AND object_id=$2 AND action='active.sample'
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [project.id, targetRunId],
      )
    ).rows[0]['QUERY PLAN'];
    assertIndexedPlan(
      activeSampleExplain,
      ['audit_log'],
      ['audit_log_project_object_action_created'],
      'audit_log active.sample lookup',
    );

    const graceExplain = (
      await client.query(
        `EXPLAIN (FORMAT JSON)
         SELECT redacted_summary, clock_timestamp() AS now FROM audit_log
         WHERE project_id=$1 AND object_id=$2 AND action='reproduction.grace'
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [project.id, targetRunId],
      )
    ).rows[0]['QUERY PLAN'];
    assertIndexedPlan(
      graceExplain,
      ['audit_log'],
      ['audit_log_project_object_action_created'],
      'audit_log reproduction.grace lookup',
    );

    const unknownIntentsExplain = (
      await client.query(
        `EXPLAIN (FORMAT JSON)
         SELECT id FROM action_intents
         WHERE project_id=$1 AND run_id=$2 AND outcome='unknown'`,
        [project.id, targetRunId],
      )
    ).rows[0]['QUERY PLAN'];
    assertIndexedPlan(
      unknownIntentsExplain,
      ['action_intents'],
      ['action_intents_unknown_outcome'],
      'action_intents unknown outcome lookup',
    );

    const runningStepsExplain = (
      await client.query(
        `EXPLAIN (FORMAT JSON)
         SELECT id, action_id FROM steps
         WHERE project_id=$1 AND run_id=$2 AND document->>'status'='running'`,
        [project.id, targetRunId],
      )
    ).rows[0]['QUERY PLAN'];
    assertIndexedPlan(
      runningStepsExplain,
      ['steps'],
      ['steps_running_by_run'],
      'steps running status lookup',
    );

    const tickDiscoverExplain = (
      await client.query(
        `EXPLAIN (FORMAT JSON)
         SELECT r.id FROM runs r WHERE r.project_id=$1 AND
           (r.status NOT IN ('completed','cancelled','failed') OR EXISTS (
             SELECT 1 FROM steps s JOIN action_intents a
               ON a.project_id=s.project_id AND a.run_id=s.run_id
              AND a.task_id=s.task_id AND a.id=s.action_id
             WHERE s.project_id=r.project_id AND s.run_id=r.id
               AND a.outcome='unknown' AND s.document->>'status'='running'))
         ORDER BY r.id`,
        [project.id],
      )
    ).rows[0]['QUERY PLAN'];
    assertIndexedPlan(
      tickDiscoverExplain,
      ['action_intents', 'steps'],
      [],
      'Coordinator.tick() discovery query',
      {
        anyOfIndexes: [
          'action_intents_unknown_outcome',
          'steps_running_by_run',
        ],
      },
    );

    const tickReconcileExplain = (
      await client.query(
        `EXPLAIN (FORMAT JSON)
         UPDATE steps s SET document=s.document||$3::jsonb
         FROM action_intents a
         WHERE a.project_id=s.project_id AND a.run_id=s.run_id
           AND a.task_id=s.task_id AND a.id=s.action_id
           AND s.project_id=$1 AND s.run_id=$2
           AND a.outcome='unknown' AND s.document->>'status'='running'
         RETURNING s.document`,
        [project.id, targetRunId, { status: 'unknown' }],
      )
    ).rows[0]['QUERY PLAN'];
    assertIndexedPlan(
      tickReconcileExplain,
      ['action_intents', 'steps'],
      [],
      'Coordinator.tick() reconciliation UPDATE',
      {
        anyOfIndexes: [
          'action_intents_unknown_outcome',
          'steps_running_by_run',
        ],
      },
    );
  });
});

test('2. Phase 1 renewal succeeds while Phase 2 hits real PG 55P03 lock_timeout: returns real leaseUntil and validationDeferred=true without aborting', async () => {
  await closeActiveRuns();
  const seeded = await seedRun({
    status: 'running',
    phase: 'execute',
    jobs: 1,
  });
  const scope = { projectId: project.id, workerId: 'p30-lock-worker' };
  const runtime = new RuntimeClient(coordinator, scope, {}, {});

  // Claim with a shorter initial lease (20s) so extending to 45s produces an
  // unambiguously later leaseUntil.
  const lease = await runtime.claim(20);
  assert.ok(lease);
  assert.equal(lease.task.runId, seeded.runId);
  const initialLeaseUntilMs = Date.parse(lease.leaseUntil);
  const proof = proofOf(lease);

  // Hold runs FOR UPDATE on a separate PG connection so Phase 2 (validateLease)
  // genuinely hits PostgreSQL's 3s lock_timeout (SQLSTATE 55P03).
  const blocker = new pg.Client({ connectionString: connection });
  await blocker.connect();
  try {
    await blocker.query('BEGIN');
    const locked = await blocker.query(
      'SELECT id FROM runs WHERE project_id=$1 AND id=$2 FOR UPDATE',
      [project.id, seeded.runId],
    );
    assert.equal(locked.rowCount, 1);

    const startedAt = Date.now();
    const hb = await runtime.heartbeat(proof, 45);
    const elapsedMs = Date.now() - startedAt;

    assert.equal(
      hb.validationDeferred,
      true,
      'Phase 2 lock_timeout must defer validation rather than throw',
    );
    assert.equal(hb.cancelRequested, false);
    assert.equal(hb.contextVersion, proof.contextVersion);
    assert.ok(
      Date.parse(hb.leaseUntil) > initialLeaseUntilMs + 15_000,
      `Phase 1 must have extended leaseUntil (${hb.leaseUntil} vs ${lease.leaseUntil})`,
    );
    assert.ok(
      elapsedMs >= 2500,
      `expected real ~3s PG lock_timeout wait, observed ${elapsedMs}ms`,
    );

    // Confirm Phase 1 actually persisted the extended lease_until in PG.
    const persisted = (
      await root.query(
        `SELECT j.lease_until AS job_lease, l.lease_until AS token_lease
         FROM jobs j
         JOIN task_leases l ON l.task_id=j.id AND l.fencing_token=j.fencing_token
         WHERE j.id=$1`,
        [proof.taskId],
      )
    ).rows[0];
    assert.equal(persisted.job_lease.toISOString(), hb.leaseUntil);
    assert.equal(persisted.token_lease.toISOString(), hb.leaseUntil);
  } finally {
    await blocker.query('ROLLBACK').catch(() => {});
    await blocker.end();
  }

  // Once the run lock clears, the next heartbeat completes Phase 2 normally.
  const normalHb = await runtime.heartbeat(proof, 45);
  assert.equal(normalHb.validationDeferred, undefined);
  assert.equal(normalHb.cancelRequested, false);
  assert.equal(normalHb.contextVersion, proof.contextVersion);
});

test('2b. Private auth expiry renews independently while repeated Phase 2 run-lock validation is deferred', async () => {
  await closeActiveRuns();
  const seeded = await seedRun({
    status: 'running',
    phase: 'execute',
    jobs: 1,
  });
  const scope = { projectId: project.id, workerId: 'p34-auth-renew-worker' };
  const runtime = new RuntimeClient(coordinator, scope, {}, {});
  const lease = await runtime.claim(20);
  assert.ok(lease);
  const proof = proofOf(lease);
  const authSessionId = await seedActiveAuthSession({
    runId: seeded.runId,
    taskId: proof.taskId,
    scope,
    proof,
  });

  const blocker = new pg.Client({ connectionString: connection });
  await blocker.connect();
  try {
    await blocker.query('BEGIN');
    const locked = await blocker.query(
      'SELECT id FROM runs WHERE project_id=$1 AND id=$2 FOR UPDATE',
      [project.id, seeded.runId],
    );
    assert.equal(locked.rowCount, 1);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await runtime.heartbeat(proof, 45);
      assert.equal(result.validationDeferred, true);
      assert.equal(result.cancelRequested, false);
    }
    const renewed = (
      await root.query(
        'SELECT expires_at FROM auth_execution_sessions WHERE id=$1',
        [authSessionId],
      )
    ).rows[0].expires_at;
    assert.ok(
      renewed.getTime() > Date.now() + 20_000,
      `auth session expiry must be renewed past repeated run-lock deferrals (${renewed.toISOString()})`,
    );
  } finally {
    await blocker.query('ROLLBACK').catch(() => {});
    await blocker.end();
  }

  const recovered = await runtime.heartbeat(proof, 45);
  assert.equal(recovered.validationDeferred, undefined);
  assert.equal(recovered.cancelRequested, false);
  await root.query(
    "UPDATE auth_execution_sessions SET status='ended',ended_at=clock_timestamp(),end_reason='interrupted' WHERE id=$1",
    [authSessionId],
  );
});

test('2c. Phase 2 heartbeat can share the run row lock with another read validator', async () => {
  await closeActiveRuns();
  const seeded = await seedRun({
    status: 'running',
    phase: 'execute',
    jobs: 1,
  });
  const scope = { projectId: project.id, workerId: 'p34-share-lock-worker' };
  const runtime = new RuntimeClient(coordinator, scope, {}, {});
  const lease = await runtime.claim(20);
  assert.ok(lease);
  const blocker = new pg.Client({ connectionString: connection });
  await blocker.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query(
      'SELECT id FROM runs WHERE project_id=$1 AND id=$2 FOR SHARE',
      [project.id, seeded.runId],
    );
    const result = await runtime.heartbeat(proofOf(lease), 45);
    assert.equal(result.validationDeferred, undefined);
    assert.equal(result.cancelRequested, false);
  } finally {
    await blocker.query('ROLLBACK').catch(() => {});
    await blocker.end();
  }
});

test('2a. pg-pool connection timeout message remains transient for heartbeat recovery', async () => {
  for (const message of [
    'Connection terminated due to connection timeout',
    'Connection terminated unexpectedly',
  ]) {
    let failure;
    try {
      mapDatabaseError({ message });
    } catch (error) {
      failure = error;
    }
    assert.ok(
      failure,
      `expected ${message} to map to DatabaseUnavailableError`,
    );
    assert.equal(isTransientDatabaseError(failure), true);
  }
});

test('3. Real lease loss (expired, wrong fencing token, non-running task, cancelled run, context_version change) still fails strictly', async () => {
  const scope = { projectId: project.id, workerId: 'p30-fencing-worker' };
  const runtime = new RuntimeClient(coordinator, scope, {}, {});

  // 3a) Wrong fencing token
  await closeActiveRuns();
  await seedRun({ status: 'running', phase: 'execute', jobs: 1 });
  const leaseA = await runtime.claim(30);
  assert.ok(leaseA);
  const proofA = proofOf(leaseA);
  await assert.rejects(
    runtime.heartbeat({ ...proofA, fencingToken: proofA.fencingToken + 1 }, 45),
    (error) => error instanceof StorageError && error.code === 'LEASE_EXPIRED',
  );

  // 3b) Expired lease
  await root.query(
    "UPDATE jobs SET lease_until = clock_timestamp() - interval '5 seconds' WHERE id=$1",
    [proofA.taskId],
  );
  await root.query(
    "UPDATE task_leases SET lease_until = clock_timestamp() - interval '5 seconds' WHERE task_id=$1 AND fencing_token=$2",
    [proofA.taskId, proofA.fencingToken],
  );
  await assert.rejects(
    runtime.heartbeat(proofA, 45),
    (error) => error instanceof StorageError && error.code === 'LEASE_EXPIRED',
  );

  // 3c) Non-running / released task
  await closeActiveRuns();
  await seedRun({ status: 'running', phase: 'execute', jobs: 1 });
  const leaseB = await runtime.claim(30);
  assert.ok(leaseB);
  const proofB = proofOf(leaseB);
  await root.query(
    "UPDATE jobs SET status='interrupted', finished_at=clock_timestamp() WHERE id=$1",
    [proofB.taskId],
  );
  await root.query(
    'UPDATE task_leases SET released_at=clock_timestamp() WHERE task_id=$1 AND fencing_token=$2',
    [proofB.taskId, proofB.fencingToken],
  );
  await assert.rejects(
    runtime.heartbeat(proofB, 45),
    (error) => error instanceof StorageError && error.code === 'LEASE_EXPIRED',
  );

  // 3d) Cancelled run returns cancelRequested=true without extending lease
  await closeActiveRuns();
  const seededC = await seedRun({
    status: 'running',
    phase: 'execute',
    jobs: 1,
  });
  const leaseC = await runtime.claim(20);
  assert.ok(leaseC);
  const proofC = proofOf(leaseC);
  await root.query(
    "UPDATE runs SET status='cancelled', version=version+1, updated_at=clock_timestamp() WHERE id=$1",
    [seededC.runId],
  );
  const cancelledHb = await runtime.heartbeat(proofC, 45);
  assert.equal(cancelledHb.cancelRequested, true);
  assert.equal(cancelledHb.leaseUntil, leaseC.leaseUntil);

  // 3e) context_version change triggers strict rejection (or version mismatch)
  await closeActiveRuns();
  const seededD = await seedRun({
    status: 'running',
    phase: 'execute',
    jobs: 1,
  });
  const leaseD = await runtime.claim(20);
  assert.ok(leaseD);
  const proofD = proofOf(leaseD);
  await root.query(
    'UPDATE runs SET context_version=context_version+1, version=version+1, updated_at=clock_timestamp() WHERE id=$1',
    [seededD.runId],
  );
  await assert.rejects(
    runtime.heartbeat(proofD, 45),
    (error) => error instanceof StorageError && error.code === 'LEASE_EXPIRED',
  );
});

test('4. pulseActiveTime migrates legacy audit_log active.sample onto run_budgets.active_sample and stops appending to audit_log', async () => {
  await closeActiveRuns();
  const seeded = await seedRun({
    status: 'running',
    phase: 'execute',
    jobs: 1,
  });
  const scope = { projectId: project.id, workerId: 'p30-sample-worker' };
  const runtime = new RuntimeClient(coordinator, scope, {}, {});

  const lease = await runtime.claim(30);
  assert.ok(lease);
  const proof = proofOf(lease);

  // Simulate an in-flight pre-059 run: run_budgets.active_sample is NULL while
  // audit_log holds the last active.sample written 4 seconds ago.
  await root.query(
    'UPDATE run_budgets SET active_sample=NULL WHERE project_id=$1 AND run_id=$2',
    [project.id, seeded.runId],
  );
  await root.query(
    `INSERT INTO audit_log(project_id, actor_id, action, object_id, result, redacted_summary, created_at)
     VALUES($1, $2, 'active.sample', $3, 'ok',
       jsonb_build_object('sampleAt', extract(epoch FROM clock_timestamp())*1000 - 4000, 'active', true, 'carry', 0.5),
       clock_timestamp() - interval '4 seconds')`,
    [project.id, admin.userId, seeded.runId],
  );

  const countAuditActiveSamples = async () =>
    Number(
      (
        await root.query(
          "SELECT count(*)::int AS c FROM audit_log WHERE project_id=$1 AND object_id=$2 AND action='active.sample'",
          [project.id, seeded.runId],
        )
      ).rows[0].c,
    );

  assert.equal(await countAuditActiveSamples(), 1);

  // First pulse after upgrade picks up the 4.5s legacy sample from audit_log,
  // charges >= 4s activeSeconds, populates run_budgets.active_sample, and adds
  // ZERO rows to audit_log.
  await coordinator.tx((client) =>
    pulseActiveTime(client, project.id, seeded.runId),
  );
  const afterFirst = (
    await root.query(
      'SELECT used, active_sample FROM run_budgets WHERE project_id=$1 AND run_id=$2',
      [project.id, seeded.runId],
    )
  ).rows[0];
  assert.ok(
    Number(afterFirst.used.activeSeconds) >= 4,
    `expected >= 4 activeSeconds from legacy fallback, got ${afterFirst.used.activeSeconds}`,
  );
  assert.ok(afterFirst.active_sample);
  assert.equal(afterFirst.active_sample.active, true);
  assert.equal(await countAuditActiveSamples(), 1);

  // Backdate run_budgets.active_sample by 3s and execute repeated pulses and
  // heartbeats: activeSeconds advances accurately and audit_log stays at 1 row.
  await root.query(
    `UPDATE run_budgets
     SET active_sample = jsonb_build_object(
       'sampleAt', extract(epoch FROM clock_timestamp())*1000 - 3000,
       'active', true,
       'carry', 0
     )
     WHERE project_id=$1 AND run_id=$2`,
    [project.id, seeded.runId],
  );
  const beforeSecond = Number(afterFirst.used.activeSeconds);
  for (let i = 0; i < 3; i += 1) {
    const hb = await runtime.heartbeat(proof, 45);
    assert.equal(hb.cancelRequested, false);
    assert.equal(hb.validationDeferred, undefined);
  }
  const afterRepeated = await coordinator.tx((client) =>
    runDTO(client, project.id, seeded.runId),
  );
  assert.ok(
    afterRepeated.budgetUsed.activeSeconds >= beforeSecond + 3,
    `expected activeSeconds >= ${beforeSecond + 3}, got ${afterRepeated.budgetUsed.activeSeconds}`,
  );
  assert.equal(
    await countAuditActiveSamples(),
    1,
    'repeated pulses/heartbeats must never append active.sample rows to audit_log',
  );
});

test('5. work() starts a task although other tasks keep adding run events while it reads', async () => {
  await closeActiveRuns();
  const seeded = await seedRun({ jobs: 1 });
  const scope = { projectId: project.id, workerId: 'busy-run-worker' };
  const runtime = new RuntimeClient(coordinator, scope, {}, {});
  const lease = await runtime.claim(30);
  assert.ok(lease);

  let reads = 0;
  let overtaken = 0;
  const prefetchLeaseRun = coordinator.prefetchLeaseRun;
  coordinator.prefetchLeaseRun = async function (...args) {
    const snapshot = await prefetchLeaseRun.apply(this, args);
    reads += 1;
    // Another task's event right after every read, unless the run is locked.
    const { rowCount } = await root.query(
      `UPDATE runs SET event_seq=event_seq+1 WHERE id=(
         SELECT id FROM runs WHERE id=$1 FOR UPDATE SKIP LOCKED)`,
      [seeded.runId],
    );
    overtaken += rowCount;
    return snapshot;
  };
  try {
    const work = await runtime.work(proofOf(lease));
    assert.equal(work.task.id, lease.task.id);
  } finally {
    delete coordinator.prefetchLeaseRun;
  }
  assert.ok(overtaken >= 2, 'the unlocked reads were overtaken');
  assert.equal(reads - overtaken, 1, 'the last read held the run lock');
});
