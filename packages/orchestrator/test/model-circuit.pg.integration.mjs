// P10 model circuit breaker against a disposable PostgreSQL 18 only.
// LOCALQA_TEST_DATABASE_URL must name a database called localqa_p10; the
// statements run through node-pg (untyped parameters) under forced RLS.
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { before, after, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  Database,
  AccountsRepository,
  ProjectRepository,
  claimGateSql,
  migrate,
  startHeldModelOutageWaits,
  RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS,
} from '@localqa/storage';
import {
  BoundModel,
  Coordinator,
  CIRCUIT_COOLDOWN_SECONDS,
  CIRCUIT_FAILURE_THRESHOLD,
  checkModelCircuitAdmission,
  createWorkerModelOptions,
  deferTaskForModelOutage,
  markModelCircuitAlive,
  recordModelCircuitOutage,
} from '../dist/index.js';

// pg is a storage dependency; resolve it from there.
const pg = createRequire(
  new URL('../../storage/package.json', import.meta.url),
)('pg');

const connection = process.env.LOCALQA_TEST_DATABASE_URL;
const uri = connection ? new URL(connection) : null;
if (!uri || uri.pathname !== '/localqa_p10')
  throw new Error('P10_REQUIRES_DISPOSABLE_PG_ONLY');

let db, root, admin, project, coordinator, profileId, profileDoc;
// A contract-valid frozen config, as in storage/test/integration.test.mjs.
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
const tx = (work) => db.actor(admin, work);
const assertAdmission = (actual, allowed, probe) => {
  assert.equal(actual.allowed, allowed);
  assert.equal(actual.probe, probe);
  assert.ok(actual.admittedAt instanceof Date);
};

async function seedRun({
  role = 'executor',
  summary = 'execute',
  jobs = 1,
} = {}) {
  const runId = randomUUID();
  const models = Object.fromEntries(
    ['coordinator', 'explorer', 'executor', 'reproducer', 'assertion'].map(
      (binding) => [binding, { profileId, version: 1 }],
    ),
  );
  await root.query(
    `INSERT INTO runs (id, project_id, creator_id, display_url, status,
     phase, completion, context_version, version, effective_config, budget_used)
     VALUES ($1,$2,$3,'https://fixture.p10.test/','running','execute','none',1,1,$4,$5)`,
    [
      runId,
      project.id,
      admin.userId,
      {
        ...example,
        allowedOrigins: ['https://fixture.p10.test'],
        budget: limits,
        models,
        environmentVersion: null,
        authProfileVersion: null,
      },
      {
        activeSeconds: 0,
        actions: 0,
        modelCalls: 0,
        reproductions: 0,
        totalTokens: 0,
      },
    ],
  );
  await root.query(
    'INSERT INTO run_budgets (project_id,run_id,limits,used) VALUES ($1,$2,$3,$4)',
    [
      project.id,
      runId,
      limits,
      {
        activeSeconds: 0,
        actions: 0,
        modelCalls: 0,
        reproductions: 0,
        totalTokens: 0,
      },
    ],
  );
  const taskIds = [];
  for (let i = 0; i < jobs; i += 1) {
    const taskId = randomUUID();
    taskIds.push(taskId);
    await root.query(
      `INSERT INTO jobs (id,project_id,run_id,case_id,unique_key,role,status,attempt,document,available_at)
       VALUES ($1,$2,$3,NULL,$4,$5,'queued',1,$6,clock_timestamp()-interval '1 second')`,
      [
        taskId,
        project.id,
        runId,
        `p10:${runId}:${i}`,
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

const breaker = async () =>
  (
    await root.query(
      'SELECT *, cooldown_until > clock_timestamp() AS cooling FROM model_profile_circuit_breakers WHERE profile_id=$1',
      [profileId],
    )
  ).rows[0];
const setBreaker = (sql, params = []) =>
  root
    .query(
      `INSERT INTO model_profile_circuit_breakers(profile_id) VALUES ($1) ON CONFLICT DO NOTHING;`,
      [profileId],
    )
    .then(() => root.query(sql, [profileId, ...params]));
const openBreaker = (cooldown = "clock_timestamp()+interval '5 minutes'") =>
  setBreaker(
    `UPDATE model_profile_circuit_breakers SET state='open',consecutive_failures=3,trip_count=1,
       cooldown_until=${cooldown},probe_task_id=NULL,probe_lease_until=NULL WHERE profile_id=$1`,
  );
const closeBreaker = () =>
  root.query(
    `UPDATE model_profile_circuit_breakers SET state='closed',consecutive_failures=0,trip_count=0,
       cooldown_until=NULL,probe_task_id=NULL,probe_lease_until=NULL WHERE profile_id=$1`,
    [profileId],
  );
const clearQueue = () =>
  root.query(
    "UPDATE jobs SET status='cancelled',lease_until=NULL WHERE project_id=$1 AND status IN ('queued','running')",
    [project.id],
  );
const proofOf = (lease) => ({
  taskId: lease.task.id,
  fencingToken: lease.fencingToken,
  leaseToken: lease.leaseToken,
  contextVersion: lease.contextVersion,
});
const scope = (workerId = 'p10-worker') => ({
  projectId: project.id,
  workerId,
});

before(async () => {
  await migrate(connection);
  db = new Database(connection);
  root = new pg.Client({ connectionString: connection });
  await root.connect();
  const user = await new AccountsRepository(db).bootstrap({
    email: 'p10-admin@fixture.test',
    displayName: 'P10 fixture',
    password: randomBytes(24).toString('hex'),
  });
  admin = { userId: user.id };
  project = await new ProjectRepository(db).create(admin, {
    name: 'P10 breaker fixture',
  });
  profileId = randomUUID();
  profileDoc = {
    id: profileId,
    version: 1,
    name: 'p10-fixture',
    endpoint: 'https://model.p10.test/v1',
    configuredModelId: 'p10-model',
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
  // model_profiles and model_profile_versions reference each other; seed
  // the fixture profile with the FK triggers off (disposable superuser).
  await root.query('BEGIN');
  await root.query("SET LOCAL session_replication_role = 'replica'");
  await root.query('INSERT INTO model_profiles(id,version) VALUES ($1,1)', [
    profileId,
  ]);
  await root.query(
    'INSERT INTO model_profile_versions(profile_id,version,document) VALUES ($1,1,$2)',
    [profileId, profileDoc],
  );
  await root.query(
    'INSERT INTO model_profile_grants(project_id,profile_id) VALUES ($1,$2)',
    [project.id, profileId],
  );
  await root.query('COMMIT');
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

test('048: both tables exist with forced RLS; reads hoist is_admin(); localqa_worker has no access', async () => {
  const policies = (
    await root.query(
      `SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies
       WHERE tablename IN ('model_profile_circuit_breakers','run_model_outage_waits') ORDER BY 1,2`,
    )
  ).rows;
  assert.equal(policies.length, 8);
  for (const policy of policies)
    assert.match(
      `${policy.qual ?? ''} ${policy.with_check ?? ''}`,
      /SELECT is_admin\(\)/,
    );
  const forced = (
    await root.query(
      "SELECT relname, relforcerowsecurity FROM pg_class WHERE relname IN ('model_profile_circuit_breakers','run_model_outage_waits')",
    )
  ).rows;
  assert.deepEqual(
    forced.map((row) => row.relforcerowsecurity),
    [true, true],
  );
  await assert.rejects(
    db.worker(scope(), (client) =>
      client.query('SELECT 1 FROM model_profile_circuit_breakers'),
    ),
  );
});

test('admission: closed passes; open cooldown refuses; after cooldown exactly one of two concurrent callers gets the probe', async () => {
  await closeBreaker();
  const a = randomUUID(),
    b = randomUUID();
  assertAdmission(
    await tx((c) => checkModelCircuitAdmission(c, profileId, a, 150)),
    true,
    false,
  );
  await openBreaker();
  assertAdmission(
    await tx((c) => checkModelCircuitAdmission(c, profileId, a, 150)),
    false,
    false,
  );
  await openBreaker("clock_timestamp()-interval '1 second'");
  // A holds its transaction open after taking the slot; B starts meanwhile.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const first = tx(async (c) => {
    const admission = await checkModelCircuitAdmission(c, profileId, a, 150);
    await held;
    return admission;
  });
  await sleep(300);
  const second = tx((c) => checkModelCircuitAdmission(c, profileId, b, 150));
  await sleep(500);
  release();
  const [ra, rb] = await Promise.all([first, second]);
  assertAdmission(ra, true, true);
  assertAdmission(rb, false, false);
  const row = await breaker();
  assert.equal(row.state, 'half_open');
  assert.equal(row.probe_task_id, a);
  // The probe lease covers the call deadline (150 s here), not 45 s.
  const leaseSeconds = (
    await root.query(
      'SELECT extract(epoch FROM probe_lease_until - clock_timestamp())::int AS s FROM model_profile_circuit_breakers WHERE profile_id=$1',
      [profileId],
    )
  ).rows[0].s;
  assert.ok(leaseSeconds > 140 && leaseSeconds <= 150, String(leaseSeconds));
  // The holder may call again; the rival stays refused.
  assertAdmission(
    await tx((c) => checkModelCircuitAdmission(c, profileId, a, 150)),
    true,
    true,
  );
  assertAdmission(
    await tx((c) => checkModelCircuitAdmission(c, profileId, b, 150)),
    false,
    false,
  );
});

test('outage counting: three 5xx open the breaker; a failure in cooldown only extends the streak; an answer closes it and ends run waits', async () => {
  await root.query(
    'DELETE FROM model_profile_circuit_breakers WHERE profile_id=$1',
    [profileId],
  );
  const { runId } = await seedRun({ jobs: 0 });
  const input = {
    projectId: project.id,
    runId,
    taskId: randomUUID(),
    profileId,
    httpStatus: 503,
  };
  for (let i = 1; i < CIRCUIT_FAILURE_THRESHOLD; i += 1) {
    await recordModelCircuitOutage(coordinator, input);
    const row = await breaker();
    assert.equal(row.state, 'closed');
    assert.equal(row.consecutive_failures, i);
  }
  await recordModelCircuitOutage(coordinator, input);
  let row = await breaker();
  assert.equal(row.state, 'open');
  assert.equal(row.trip_count, 1);
  assert.equal(row.last_http_status, 503);
  const cooldown = (
    await root.query(
      'SELECT extract(epoch FROM cooldown_until - opened_at)::int AS s FROM model_profile_circuit_breakers WHERE profile_id=$1',
      [profileId],
    )
  ).rows[0].s;
  assert.equal(cooldown, CIRCUIT_COOLDOWN_SECONDS[0]);
  await recordModelCircuitOutage(coordinator, { ...input, httpStatus: null });
  row = await breaker();
  assert.equal(row.state, 'open');
  assert.equal(row.trip_count, 1);
  assert.equal(row.consecutive_failures, 4);
  const opened = (
    await root.query(
      "SELECT count(*)::int AS n FROM audit_log WHERE action='model.circuit.opened' AND object_id=$1",
      [runId],
    )
  ).rows[0].n;
  assert.equal(opened, 1);
  // A run waiting on this breaker for 10 s.
  await root.query(
    `INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waiting_since,exhausted_at,waited_seconds)
     VALUES ($1,$2,$3,clock_timestamp()-interval '10 seconds',clock_timestamp()+interval '1 hour',5)`,
    [project.id, runId, profileId],
  );
  // It can close only from a probe admitted after the cooldown elapsed.
  await root.query(
    "UPDATE model_profile_circuit_breakers SET cooldown_until=clock_timestamp()-interval '1 second' WHERE profile_id=$1",
    [profileId],
  );
  const probeAdmission = await tx((c) =>
    checkModelCircuitAdmission(c, profileId, input.taskId, 150),
  );
  assert.equal(probeAdmission.allowed, true);
  assert.equal(probeAdmission.probe, true);
  await tx((c) =>
    markModelCircuitAlive(c, {
      projectId: project.id,
      runId,
      taskId: input.taskId,
      profileId,
      probe: probeAdmission.probe,
      admittedAt: probeAdmission.admittedAt,
    }),
  );
  row = await breaker();
  assert.equal(row.state, 'closed');
  assert.equal(row.consecutive_failures, 0);
  assert.equal(row.trip_count, 0);
  const wait = (
    await root.query('SELECT * FROM run_model_outage_waits WHERE run_id=$1', [
      runId,
    ])
  ).rows[0];
  assert.equal(wait.waiting_since, null);
  assert.equal(wait.exhausted_at, null);
  assert.ok(
    wait.waited_seconds >= 15 && wait.waited_seconds <= 17,
    String(wait.waited_seconds),
  );
  // A streak an earlier-admitted call saw is reset by any answer.
  await recordModelCircuitOutage(coordinator, input);
  assert.equal((await breaker()).consecutive_failures, 1);
  const closedAdmission = await tx((c) =>
    checkModelCircuitAdmission(c, profileId, input.taskId, 150),
  );
  await tx((c) =>
    markModelCircuitAlive(c, {
      projectId: project.id,
      runId,
      taskId: input.taskId,
      profileId,
      probe: closedAdmission.probe,
      admittedAt: closedAdmission.admittedAt,
    }),
  );
  assert.equal((await breaker()).consecutive_failures, 0);

  // A request admitted while closed cannot later close the trip it helped open.
  const staleAdmission = await tx((c) =>
    checkModelCircuitAdmission(c, profileId, input.taskId, 150),
  );
  assert.equal(staleAdmission.probe, false);
  for (let i = 0; i < CIRCUIT_FAILURE_THRESHOLD; i += 1)
    await recordModelCircuitOutage(coordinator, input);
  assert.equal((await breaker()).state, 'open');
  await tx((c) =>
    markModelCircuitAlive(c, {
      projectId: project.id,
      runId,
      taskId: input.taskId,
      profileId,
      probe: staleAdmission.probe,
      admittedAt: staleAdmission.admittedAt,
    }),
  );
  assert.equal((await breaker()).state, 'open');
});

test('claim gate: open breaker holds model work, preflight still runs, half-open admits one claim, a spent run wait releases its work', async () => {
  await clearQueue();
  await closeBreaker();
  const held = await seedRun({ jobs: 2 });
  const pre = await seedRun({ role: 'coordinator', summary: 'preflight' });
  await openBreaker();
  const first = await coordinator.claim(scope(), 45);
  assert.equal(
    first?.task.id,
    pre.taskIds[0],
    'only preflight is claimable while open',
  );
  assert.equal(await coordinator.claim(scope(), 45), null);
  // Project picking uses the same gate text.
  const picked = await tx((c) =>
    c.query(
      `SELECT DISTINCT j.project_id FROM jobs j JOIN runs r ON r.project_id=j.project_id AND r.id=j.run_id
       WHERE j.status='queued' AND j.available_at<=clock_timestamp() AND r.status IN ('queued','running')
         AND ${claimGateSql(true)}`,
    ),
  );
  assert.equal(picked.rows.length, 0);
  // Ready held work starts the run's outage wait once.
  assert.equal(await tx((c) => startHeldModelOutageWaits(c, project.id)), 1);
  assert.equal(await tx((c) => startHeldModelOutageWaits(c, project.id)), 0);
  const wait = (
    await root.query('SELECT * FROM run_model_outage_waits WHERE run_id=$1', [
      held.runId,
    ])
  ).rows[0];
  assert.ok(wait.waiting_since);
  // Cooldown over: one claim becomes the probe, the other job stays held.
  await openBreaker("clock_timestamp()-interval '1 second'");
  const probe = await coordinator.claim(scope('p10-worker-b'), 45);
  assert.ok(held.taskIds.includes(probe?.task.id));
  const row = await breaker();
  assert.equal(row.state, 'half_open');
  assert.equal(row.probe_task_id, probe.task.id);
  assert.equal(await coordinator.claim(scope('p10-worker-c'), 45), null);
  // The run's allowance is spent: the open breaker no longer holds its work.
  await openBreaker();
  await root.query(
    'UPDATE run_model_outage_waits SET waited_seconds=$2,waiting_since=NULL,exhausted_at=NULL WHERE run_id=$1',
    [held.runId, RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS],
  );
  const released = await coordinator.claim(scope('p10-worker-d'), 45);
  assert.ok(held.taskIds.includes(released?.task.id));
  await clearQueue();
});

test('defer: a single 503 (breaker closed) is refused; with the breaker open the task is requeued behind the cooldown with its lease and slot released', async () => {
  await clearQueue();
  await closeBreaker();
  const { runId, taskIds } = await seedRun({ jobs: 1 });
  const lease = await coordinator.claim(scope(), 45);
  assert.equal(lease?.task.id, taskIds[0]);
  const proof = proofOf(lease);
  assert.equal(
    await deferTaskForModelOutage(coordinator, scope(), proof, {
      code: 'SERVICE_UNAVAILABLE',
    }),
    false,
  );
  await openBreaker();
  assert.equal(
    await deferTaskForModelOutage(coordinator, scope(), proof, {
      code: 'MODEL_TIMEOUT',
    }),
    false,
  );
  assert.equal(
    await deferTaskForModelOutage(coordinator, scope(), proof, {
      code: 'RATE_LIMITED',
    }),
    false,
  );
  assert.equal(
    await deferTaskForModelOutage(coordinator, scope(), proof, {
      code: 'SERVICE_UNAVAILABLE',
    }),
    true,
  );
  const job = (
    await root.query(
      `SELECT status, lease_until, result,
         available_at >= (SELECT cooldown_until FROM model_profile_circuit_breakers WHERE profile_id=$2) AS behind_cooldown
       FROM jobs WHERE id=$1`,
      [taskIds[0], profileId],
    )
  ).rows[0];
  assert.equal(job.status, 'queued');
  assert.equal(job.lease_until, null);
  assert.equal(job.behind_cooldown, true);
  assert.equal(job.result.modelOutageWait.deferCount, 1);
  const open = (
    await root.query(
      "SELECT (SELECT count(*)::int FROM task_leases WHERE task_id=$1 AND released_at IS NULL) AS leases, (SELECT count(*)::int FROM budget_reservations WHERE task_id=$1 AND kind='concurrency' AND status='reserved') AS slots",
      [taskIds[0]],
    )
  ).rows[0];
  assert.deepEqual(open, { leases: 0, slots: 0 });
  const wait = (
    await root.query('SELECT * FROM run_model_outage_waits WHERE run_id=$1', [
      runId,
    ])
  ).rows[0];
  assert.ok(wait.waiting_since && wait.exhausted_at);
  // The old lease is gone.
  assert.equal(
    await deferTaskForModelOutage(coordinator, scope(), proof, {
      code: 'SERVICE_UNAVAILABLE',
    }),
    false,
  );
  await clearQueue();
});

test('defer refuses a task that recorded a business write, and a run whose outage wait is spent', async () => {
  await clearQueue();
  await closeBreaker();
  const write = await seedRun({ jobs: 1 });
  const lease = await coordinator.claim(scope(), 45);
  assert.equal(lease?.task.id, write.taskIds[0]);
  const reservation = randomUUID();
  await root.query(
    `INSERT INTO budget_reservations(id,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,status)
     VALUES ($1,$2,$3,$4,$5,$6,'action','{"actions":1}','settled')`,
    [
      reservation,
      project.id,
      write.runId,
      lease.task.id,
      randomUUID(),
      lease.fencingToken,
    ],
  );
  await root.query(
    `INSERT INTO action_intents(id,project_id,run_id,task_id,fencing_token,context_version,reservation_id,tool_call,business_write_kind)
     VALUES ($1,$2,$3,$4,$5,1,$6,'{"name":"click","args":{}}','submit')`,
    [
      randomUUID(),
      project.id,
      write.runId,
      lease.task.id,
      lease.fencingToken,
      reservation,
    ],
  );
  await openBreaker();
  assert.equal(
    await deferTaskForModelOutage(coordinator, scope(), proofOf(lease), {
      code: 'SERVICE_UNAVAILABLE',
    }),
    false,
  );
  await clearQueue();
  await closeBreaker();
  const spent = await seedRun({ jobs: 1 });
  const lease2 = await coordinator.claim(scope(), 45);
  assert.equal(lease2?.task.id, spent.taskIds[0]);
  await root.query(
    `INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waiting_since,exhausted_at,waited_seconds)
     VALUES ($1,$2,$3,clock_timestamp()-interval '61 minutes',clock_timestamp()-interval '1 minute',0)`,
    [project.id, spent.runId, profileId],
  );
  await openBreaker();
  assert.equal(
    await deferTaskForModelOutage(coordinator, scope(), proofOf(lease2), {
      code: 'SERVICE_UNAVAILABLE',
    }),
    false,
  );
  await clearQueue();
});

test('defer still refuses a task whose create intent was settled as "no write observed" (review p156)', async () => {
  await clearQueue();
  await closeBreaker();
  const opened = await seedRun({ jobs: 1 });
  const lease = await coordinator.claim(scope(), 45);
  assert.equal(lease?.task.id, opened.taskIds[0]);
  const reservation = randomUUID();
  await root.query(
    `INSERT INTO budget_reservations(id,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,status)
     VALUES ($1,$2,$3,$4,$5,$6,'action','{"actions":1}','settled')`,
    [
      reservation,
      project.id,
      opened.runId,
      lease.task.id,
      randomUUID(),
      lease.fencingToken,
    ],
  );
  await root.query(
    `INSERT INTO action_intents(id,project_id,run_id,task_id,fencing_token,context_version,reservation_id,tool_call,business_write_kind,outcome,write_observation)
     VALUES ($1,$2,$3,$4,$5,1,$6,'{"name":"click","args":{}}','create','succeeded','none_observed')`,
    [
      randomUUID(),
      project.id,
      opened.runId,
      lease.task.id,
      lease.fencingToken,
      reservation,
    ],
  );
  await openBreaker();
  assert.equal(
    await deferTaskForModelOutage(coordinator, scope(), proofOf(lease), {
      code: 'SERVICE_UNAVAILABLE',
    }),
    false,
    'never replayed from the beginning: it may still have written',
  );
  await clearQueue();
  await closeBreaker();
});

test('BoundModel over real PostgreSQL: 5xx streak opens the breaker, open breaker refuses without a request, failed probe escalates, 429 frees the probe, 200 closes', async () => {
  await clearQueue();
  await root.query(
    'DELETE FROM model_profile_circuit_breakers WHERE profile_id=$1',
    [profileId],
  );
  const { taskIds } = await seedRun({ jobs: 1 });
  const lease = await coordinator.claim(scope(), 45);
  assert.equal(lease?.task.id, taskIds[0]);
  const proof = proofOf(lease);
  let status = 503;
  let httpCalls = 0;
  const transport = async () => {
    httpCalls += 1;
    if (status !== 200)
      return new Response('{"error":"unavailable"}', { status });
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: '{"done":true,"toolCalls":[]}' },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 6 },
      }),
      { status: 200 },
    );
  };
  const model = new BoundModel(
    coordinator,
    scope(),
    createWorkerModelOptions({
      transport,
      load: async () => ({
        document: profileDoc,
        apiKey: 'test-key-not-logged',
      }),
    }),
  );
  const payload = {
    purpose: 'decide',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '观察当前页面。' }] },
    ],
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['done', 'toolCalls'],
      properties: { done: { type: 'boolean' }, toolCalls: { type: 'array' } },
    },
    maxOutputTokens: 256,
  };
  // Each logical call retries a 503 twice and counts one outage.
  for (let i = 1; i <= CIRCUIT_FAILURE_THRESHOLD; i += 1) {
    const record = await model.call(proof, 'executor', payload);
    assert.equal(record.errorCode, 'SERVICE_UNAVAILABLE');
    assert.equal(record.providerCalls, 3);
  }
  assert.equal(httpCalls, CIRCUIT_FAILURE_THRESHOLD * 3);
  assert.equal((await breaker()).state, 'open');
  const refused = await model.call(proof, 'executor', payload);
  assert.equal(refused.providerCalls, 0);
  assert.equal(refused.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(httpCalls, CIRCUIT_FAILURE_THRESHOLD * 3);
  // After the cooldown the probe still gets a 503: reopen with the next cooldown.
  await root.query(
    "UPDATE model_profile_circuit_breakers SET cooldown_until=clock_timestamp()-interval '1 second' WHERE profile_id=$1",
    [profileId],
  );
  await model.call(proof, 'executor', payload);
  let row = await breaker();
  assert.equal(row.state, 'open');
  assert.equal(row.trip_count, 2);
  // A 429 probe says nothing about the outage: slot freed, state kept.
  await root.query(
    "UPDATE model_profile_circuit_breakers SET cooldown_until=clock_timestamp()-interval '1 second' WHERE profile_id=$1",
    [profileId],
  );
  status = 429;
  await model.call(proof, 'executor', payload);
  row = await breaker();
  assert.equal(row.state, 'half_open');
  assert.equal(row.probe_task_id, null);
  assert.equal(row.trip_count, 2);
  // A 200 proves the provider is back.
  status = 200;
  const ok = await model.call(proof, 'executor', payload);
  assert.equal(ok.requestResult, 'ok');
  row = await breaker();
  assert.equal(row.state, 'closed');
  assert.equal(row.consecutive_failures, 0);
  assert.equal(row.trip_count, 0);
  await clearQueue();
});

// P16 #2 / #7 over real PostgreSQL, driven through BoundModel. One transport
// serves every BoundModel; each provider send takes the next scripted step.
function scriptedTransport() {
  const steps = [];
  let fallback = { status: 200 };
  let sends = 0;
  const okBody = (content) =>
    new Response(
      JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content } }],
        usage: { prompt_tokens: 10, completion_tokens: 6 },
      }),
      { status: 200 },
    );
  const transport = async () => {
    sends += 1;
    const step = steps.shift() ?? fallback;
    const status = step.hold ? await step.hold : step.status;
    if (step.sse)
      return new Response(
        'event: error\ndata: {"error":{"message":"embedded provider failure"}}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    if (status !== 200)
      return new Response('{"error":"unavailable"}', { status });
    return okBody(step.content ?? '{"done":true,"toolCalls":[]}');
  };
  return {
    transport,
    sends: () => sends,
    push: (step) => steps.push(step),
    setFallback: (step) => {
      fallback = step;
    },
    /** A step whose HTTP status is decided later; resolve(status) releases it. */
    held: () => {
      let release;
      const hold = new Promise((resolve) => {
        release = resolve;
      });
      steps.push({ hold });
      return release;
    },
  };
}

const p16Payload = {
  purpose: 'decide',
  messages: [
    { role: 'user', content: [{ type: 'text', text: '观察当前页面。' }] },
  ],
  outputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['done', 'toolCalls'],
    properties: { done: { type: 'boolean' }, toolCalls: { type: 'array' } },
  },
  maxOutputTokens: 256,
};
const p16Model = (script, workerId) =>
  new BoundModel(
    coordinator,
    scope(workerId),
    createWorkerModelOptions({
      transport: script.transport,
      load: async () => ({
        document: profileDoc,
        apiKey: 'test-key-not-logged',
      }),
    }),
  );
const untilSends = async (script, n) => {
  for (let i = 0; i < 400 && script.sends() < n; i += 1) await sleep(25);
  assert.ok(script.sends() >= n, `expected ${n} provider sends`);
};
const closedAudits = async (runId) =>
  (
    await root.query(
      "SELECT redacted_summary FROM audit_log WHERE action='model.circuit.closed' AND object_id=$1",
      [runId],
    )
  ).rows;
const tripBreaker = async (runId, taskId) => {
  for (let i = 0; i < CIRCUIT_FAILURE_THRESHOLD; i += 1)
    await recordModelCircuitOutage(coordinator, {
      projectId: project.id,
      runId,
      taskId,
      profileId,
      httpStatus: 503,
    });
  assert.equal((await breaker()).state, 'open');
};

test('P16 #2: a call admitted before the trip cannot close the breaker or the newer half-open probe; that probe closes it', async () => {
  await clearQueue();
  await root.query(
    'DELETE FROM model_profile_circuit_breakers WHERE profile_id=$1',
    [profileId],
  );
  const { runId } = await seedRun({ jobs: 2 });
  const leaseA = await coordinator.claim(scope('p16-a'), 45);
  const leaseB = await coordinator.claim(scope('p16-b'), 45);
  assert.ok(leaseA && leaseB && leaseA.task.id !== leaseB.task.id);
  const script = scriptedTransport();
  // A is admitted while the breaker is closed and waits on the provider.
  const releaseA = script.held();
  const callA = p16Model(script, 'p16-a').call(
    proofOf(leaseA),
    'executor',
    p16Payload,
  );
  await untilSends(script, 1);
  await tripBreaker(runId, leaseB.task.id);
  await root.query(
    "UPDATE model_profile_circuit_breakers SET cooldown_until=clock_timestamp()-interval '1 second' WHERE profile_id=$1",
    [profileId],
  );
  // B takes the half-open probe after the cooldown and is in flight too.
  const releaseB = script.held();
  const callB = p16Model(script, 'p16-b').call(
    proofOf(leaseB),
    'executor',
    p16Payload,
  );
  await untilSends(script, 2);
  let row = await breaker();
  assert.equal(row.state, 'half_open');
  assert.equal(row.probe_task_id, leaseB.task.id);
  releaseA(200);
  assert.equal((await callA).requestResult, 'ok');
  row = await breaker();
  assert.equal(row.state, 'half_open', 'the older success must not close');
  assert.equal(row.probe_task_id, leaseB.task.id);
  assert.equal((await closedAudits(runId)).length, 0);
  releaseB(200);
  assert.equal((await callB).requestResult, 'ok');
  row = await breaker();
  assert.equal(row.state, 'closed');
  const audits = await closedAudits(runId);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].redacted_summary.taskId, leaseB.task.id);
  await clearQueue();
});

test('P16 #2/#7: a schema repair that meets the trip and ends in 503 counts one outage, never closes, and records repairCount with schema paths', async () => {
  await clearQueue();
  await root.query(
    'DELETE FROM model_profile_circuit_breakers WHERE profile_id=$1',
    [profileId],
  );
  const { runId } = await seedRun({ jobs: 1 });
  const lease = await coordinator.claim(scope('p16-repair'), 45);
  assert.ok(lease);
  const script = scriptedTransport();
  // Round one answers 200 with a schema mismatch; the repair round is held.
  script.push({
    status: 200,
    content: '{"done":"LEAK_SENTINEL","toolCalls":[]}',
  });
  const releaseRepair = script.held();
  script.setFallback({ status: 503 });
  const call = p16Model(script, 'p16-repair').call(
    proofOf(lease),
    'executor',
    p16Payload,
  );
  await untilSends(script, 2);
  await tripBreaker(runId, lease.task.id);
  const tripped = await breaker();
  releaseRepair(503);
  const record = await call;
  assert.equal(record.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(record.repairCount, 1);
  // Round one, the held repair send and its two transient retries.
  assert.equal(record.providerCalls, 4);
  const row = await breaker();
  assert.equal(row.state, 'open');
  assert.equal(row.consecutive_failures, tripped.consecutive_failures + 1);
  assert.equal(row.trip_count, tripped.trip_count);
  assert.equal(
    new Date(row.cooldown_until).getTime(),
    new Date(tripped.cooldown_until).getTime(),
  );
  assert.equal((await closedAudits(runId)).length, 0);
  const requests = (
    await root.query(
      'SELECT redacted_diagnostic AS d FROM model_requests WHERE task_id=$1 ORDER BY request_id',
      [lease.task.id],
    )
  ).rows;
  assert.equal(requests.length, 4);
  for (const { d } of requests) {
    assert.equal(d.repairCount, 1);
    assert.deepEqual(d.schemaErrorTrace, ['/done:type']);
    assert.ok(Array.isArray(d.outputShapeDiagnostics));
    assert.ok(
      d.outputShapeDiagnostics.every((shape) =>
        ['empty', '1-64', '65-256', '257-1024', '1025-4096', '4097+'].includes(
          shape.lengthBucket,
        ),
      ),
    );
  }
  assert.ok(!JSON.stringify(requests).includes('LEAK_SENTINEL'));
  // P16 review D1: each failed send settles its input estimate only; the
  // output reservation (256 here) is released and the output stays unknown.
  const budgets = (
    await root.query(
      `SELECT b.status,b.reserved,b.charged,m.status AS request_status,m.redacted_diagnostic AS d
       FROM model_requests m JOIN budget_reservations b ON b.id=m.reservation_id
       WHERE m.task_id=$1`,
      [lease.task.id],
    )
  ).rows;
  assert.equal(budgets.length, 4);
  const failed = budgets.filter((row) => row.d.httpStatus === 503);
  assert.equal(failed.length, 3);
  for (const row of failed) {
    assert.equal(row.status, 'settled');
    assert.equal(row.request_status, 'settled');
    assert.equal(row.d.usageSource, 'estimated');
    assert.equal(row.d.outputTokens, null);
    assert.equal(row.charged.modelCalls, 1);
    assert.equal(row.reserved.totalTokens - row.charged.totalTokens, 256);
  }
  await clearQueue();
});

test('P16 #2: an HTTP-200 SSE frame with an embedded SERVICE_UNAVAILABLE counts as an outage, not an answer', async () => {
  await clearQueue();
  await root.query(
    'DELETE FROM model_profile_circuit_breakers WHERE profile_id=$1',
    [profileId],
  );
  const { runId } = await seedRun({ jobs: 1 });
  const lease = await coordinator.claim(scope('p16-sse'), 45);
  assert.ok(lease);
  // Two earlier outages: an embedded-error 200 must be the third, not a reset.
  for (let i = 0; i < CIRCUIT_FAILURE_THRESHOLD - 1; i += 1)
    await recordModelCircuitOutage(coordinator, {
      projectId: project.id,
      runId,
      taskId: lease.task.id,
      profileId,
      httpStatus: 503,
    });
  const previous = process.env.LOCALQA_OPENAI_STREAM;
  process.env.LOCALQA_OPENAI_STREAM = '1';
  try {
    const script = scriptedTransport();
    script.setFallback({ sse: true, status: 200 });
    const record = await p16Model(script, 'p16-sse').call(
      proofOf(lease),
      'executor',
      p16Payload,
    );
    assert.equal(record.errorCode, 'SERVICE_UNAVAILABLE');
    // The error frame came before any generated content, so the call retries
    // in place twice; the breaker below still counts it as one outage.
    assert.equal(script.sends(), 3);
  } finally {
    if (previous === undefined) delete process.env.LOCALQA_OPENAI_STREAM;
    else process.env.LOCALQA_OPENAI_STREAM = previous;
  }
  const row = await breaker();
  assert.equal(row.state, 'open');
  assert.equal(row.consecutive_failures, CIRCUIT_FAILURE_THRESHOLD);
  assert.equal(row.last_http_status, 200);
  await clearQueue();
});

test('P16 #7: a repaired call keeps repairCount and first-round schema paths on every model request of the call', async () => {
  await clearQueue();
  await closeBreaker();
  await seedRun({ jobs: 1 });
  const lease = await coordinator.claim(scope('p16-repaired'), 45);
  assert.ok(lease);
  const script = scriptedTransport();
  script.push({
    status: 200,
    content: '{"done":"LEAK_SENTINEL","toolCalls":[]}',
  });
  script.push({ status: 200, content: '{"done":true,"toolCalls":[]}' });
  const record = await p16Model(script, 'p16-repaired').call(
    proofOf(lease),
    'executor',
    p16Payload,
  );
  assert.equal(record.requestResult, 'repaired');
  const requests = (
    await root.query(
      'SELECT status,redacted_diagnostic AS d FROM model_requests WHERE task_id=$1 ORDER BY request_id',
      [lease.task.id],
    )
  ).rows;
  assert.equal(requests.length, 2);
  for (const { status, d } of requests) {
    assert.equal(status, 'settled');
    assert.equal(d.repairCount, 1);
    assert.deepEqual(d.schemaErrorTrace, ['/done:type']);
    assert.ok(Array.isArray(d.outputShapeDiagnostics));
    assert.equal(
      typeof d.outputShapeDiagnostics[0]?.containsCodeFence,
      'boolean',
    );
    assert.equal(
      typeof d.outputShapeDiagnostics[0]?.hasOpeningBrace,
      'boolean',
    );
    assert.equal(
      typeof d.outputShapeDiagnostics[0]?.hasClosingBrace,
      'boolean',
    );
  }
  assert.ok(!JSON.stringify(requests).includes('LEAK_SENTINEL'));
  await clearQueue();
});
