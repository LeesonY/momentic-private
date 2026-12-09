// P25 #12 (run_model_outage_waits cleanup & write guard) against a disposable
// PostgreSQL 18 only (scripts/test-pg.mjs or direct LOCALQA_TEST_DATABASE_URL /
// DATABASE_URL). Runs every statement through node-pg (untyped parameters)
// under forced RLS and real database triggers.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import {
  AccountsRepository,
  Database,
  ProjectRepository,
  RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS,
  migrate,
  reconcileStaleModelOutageWaits,
  runDTO,
  startHeldModelOutageWaits,
} from '@localqa/storage';
import {
  Coordinator,
  deferTaskForModelOutage,
  startRunModelOutageWait,
} from '../dist/index.js';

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
let coordinator;
let profileId;
let secondProfileId;

const tx = (work) => db.actor(admin, work);
const scope = (workerId = 'p26-pg-worker') => ({
  projectId: project.id,
  workerId,
});
const proofOf = (lease) => ({
  taskId: lease.task.id,
  fencingToken: lease.fencingToken,
  leaseToken: lease.leaseToken,
  contextVersion: lease.contextVersion,
});

async function seedProfile(name) {
  const id = randomUUID();
  const doc = {
    id,
    version: 1,
    name,
    endpoint: `https://${name}.p26.test/v1`,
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
  bindingProfileId = profileId,
  status = 'running',
  phase = 'execute',
  terminationReason = null,
  role = 'executor',
  summary = 'execute',
  jobs = 1,
  availableOffset = "-interval '1 second'",
} = {}) {
  const runId = randomUUID();
  const models = Object.fromEntries(
    ['coordinator', 'explorer', 'executor', 'reproducer', 'assertion'].map(
      (binding) => [binding, { profileId: bindingProfileId, version: 1 }],
    ),
  );
  await root.query(
    `INSERT INTO runs (id, project_id, creator_id, display_url, status,
     phase, completion, termination_reason, context_version, version,
     effective_config, budget_used)
     VALUES ($1,$2,$3,'https://fixture.p26.test/',$4,$5,'none',$6,1,1,$7,$8)`,
    [
      runId,
      project.id,
      admin.userId,
      status,
      phase,
      terminationReason,
      {
        ...example,
        allowedOrigins: ['https://fixture.p26.test'],
        budget: limits,
        models,
        environmentVersion: null,
        authProfileVersion: null,
      },
      EMPTY_USED,
    ],
  );
  await root.query(
    'INSERT INTO run_budgets (project_id,run_id,limits,used) VALUES ($1,$2,$3,$4)',
    [project.id, runId, limits, EMPTY_USED],
  );
  const taskIds = [];
  for (let i = 0; i < jobs; i += 1) {
    const taskId = randomUUID();
    taskIds.push(taskId);
    await root.query(
      `INSERT INTO jobs (id,project_id,run_id,case_id,unique_key,role,status,attempt,document,available_at)
       VALUES ($1,$2,$3,NULL,$4,$5,'queued',1,$6,clock_timestamp() ${availableOffset})`,
      [
        taskId,
        project.id,
        runId,
        `p26:${runId}:${i}`,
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

async function openBreaker(
  pid = profileId,
  cooldown = "clock_timestamp()+interval '5 minutes'",
) {
  await root.query(
    `INSERT INTO model_profile_circuit_breakers(profile_id,state,consecutive_failures,trip_count,opened_at,cooldown_until,probe_task_id,probe_lease_until,updated_at)
     VALUES ($1,'open',3,1,clock_timestamp(),${cooldown},NULL,NULL,clock_timestamp())
     ON CONFLICT (profile_id) DO UPDATE SET
       state='open',consecutive_failures=3,trip_count=1,
       opened_at=clock_timestamp(),cooldown_until=${cooldown},
       probe_task_id=NULL,probe_lease_until=NULL,updated_at=clock_timestamp()`,
    [pid],
  );
}

async function closeBreaker(pid = profileId) {
  await root.query(
    `INSERT INTO model_profile_circuit_breakers(profile_id,state,consecutive_failures,trip_count,opened_at,cooldown_until,probe_task_id,probe_lease_until,updated_at)
     VALUES ($1,'closed',0,0,NULL,NULL,NULL,NULL,clock_timestamp())
     ON CONFLICT (profile_id) DO UPDATE SET
       state='closed',consecutive_failures=0,trip_count=0,
       opened_at=NULL,cooldown_until=NULL,
       probe_task_id=NULL,probe_lease_until=NULL,updated_at=clock_timestamp()`,
    [pid],
  );
}

async function clearQueue() {
  await root.query(
    "UPDATE jobs SET status='cancelled',lease_until=NULL WHERE project_id=$1 AND status IN ('queued','running')",
    [project.id],
  );
}

async function closePriorRuns() {
  await clearQueue();
  await root.query(
    "UPDATE runs SET status='completed',phase='finalize',termination_reason='normal',version=version+1,updated_at=clock_timestamp() WHERE project_id=$1 AND status NOT IN ('completed','cancelled','failed')",
    [project.id],
  );
  await root.query('DELETE FROM run_model_outage_waits WHERE project_id=$1', [
    project.id,
  ]);
}

async function readWait(runId) {
  return (
    await root.query('SELECT * FROM run_model_outage_waits WHERE run_id=$1', [
      runId,
    ])
  ).rows[0];
}

before(async () => {
  await migrate(connection);
  db = new Database(connection);
  root = new pg.Client({ connectionString: connection });
  await root.connect();
  const user = await new AccountsRepository(db).bootstrap({
    email: 'p26-pg-admin@fixture.test',
    displayName: 'P26 PG fixture',
    password: randomBytes(24).toString('hex'),
  });
  admin = { userId: user.id };
  project = await new ProjectRepository(db).create(admin, {
    name: 'P26 outage waits cleanup fixture',
  });
  profileId = await seedProfile('p26-primary');
  secondProfileId = await seedProfile('p26-secondary');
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

test('1. write guard blocks run_model_outage_waits writes when breaker is closed (direct, existing closed row, and concurrent close during defer)', async () => {
  await clearQueue();
  await closeBreaker(profileId);
  await closeBreaker(secondProfileId);

  // 1a) Direct write attempt with breaker closed: SQL guard intercepts completely.
  const fresh = await seedRun({ jobs: 1 });
  const wroteFresh = await tx((c) =>
    startRunModelOutageWait(c, {
      projectId: project.id,
      runId: fresh.runId,
      profileId,
    }),
  );
  assert.equal(wroteFresh, false);
  assert.equal(await readWait(fresh.runId), undefined);

  // startHeldModelOutageWaits is also a no-op while breakers are closed.
  assert.equal(await tx((c) => startHeldModelOutageWaits(c, project.id)), 0);
  assert.equal(await readWait(fresh.runId), undefined);

  // 1b) Existing row with waiting_since=NULL (prior closed outage) stays NULL when breaker is closed.
  await root.query(
    `INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waiting_since,exhausted_at,waited_seconds)
     VALUES ($1,$2,$3,NULL,NULL,90)`,
    [project.id, fresh.runId, profileId],
  );
  const wroteExisting = await tx((c) =>
    startRunModelOutageWait(c, {
      projectId: project.id,
      runId: fresh.runId,
      profileId,
    }),
  );
  assert.equal(wroteExisting, false);
  const afterExisting = await readWait(fresh.runId);
  assert.equal(afterExisting.waiting_since, null);
  assert.equal(afterExisting.exhausted_at, null);
  assert.equal(afterExisting.waited_seconds, 90);

  // 1c) Concurrent close race inside deferTaskForModelOutage:
  // Breaker is open when deferTaskForModelOutage reads it, then another
  // committed connection closes the breaker right before startRunModelOutageWait.
  // SQL guard must intercept the wait insert so no orphan waiting_since row is created.
  await clearQueue();
  await closeBreaker(profileId);
  const raceNew = await seedRun({ jobs: 1 });
  const leaseNew = await coordinator.claim(scope('p26-race-1'), 45);
  assert.equal(leaseNew?.task.id, raceNew.taskIds[0]);
  await openBreaker(profileId);

  const origReleaseSlots = coordinator.releaseSlots.bind(coordinator);
  let closedOnce = false;
  coordinator.releaseSlots = async (client, projId, taskId) => {
    await origReleaseSlots(client, projId, taskId);
    if (!closedOnce) {
      closedOnce = true;
      await closeBreaker(profileId);
    }
  };
  try {
    const deferred = await deferTaskForModelOutage(
      coordinator,
      scope('p26-race-1'),
      proofOf(leaseNew),
      { code: 'SERVICE_UNAVAILABLE' },
    );
    assert.equal(deferred, true);
  } finally {
    coordinator.releaseSlots = origReleaseSlots;
  }
  assert.equal(
    await readWait(raceNew.runId),
    undefined,
    'concurrent breaker close leaves zero orphan run_model_outage_waits row',
  );
  const jobAfterRace = (
    await root.query('SELECT status, lease_until FROM jobs WHERE id=$1', [
      raceNew.taskIds[0],
    ])
  ).rows[0];
  assert.equal(jobAfterRace.status, 'queued');
  assert.equal(jobAfterRace.lease_until, null);

  // 1d) Same concurrent close race when the run already has a prior closed wait row.
  await clearQueue();
  await closeBreaker(profileId);
  const racePrior = await seedRun({ jobs: 1 });
  await root.query(
    `INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waiting_since,exhausted_at,waited_seconds)
     VALUES ($1,$2,$3,NULL,NULL,75)`,
    [project.id, racePrior.runId, profileId],
  );
  const leasePrior = await coordinator.claim(scope('p26-race-2'), 45);
  assert.equal(leasePrior?.task.id, racePrior.taskIds[0]);
  await openBreaker(profileId);

  closedOnce = false;
  coordinator.releaseSlots = async (client, projId, taskId) => {
    await origReleaseSlots(client, projId, taskId);
    if (!closedOnce) {
      closedOnce = true;
      await closeBreaker(profileId);
    }
  };
  try {
    const deferred = await deferTaskForModelOutage(
      coordinator,
      scope('p26-race-2'),
      proofOf(leasePrior),
      { code: 'SERVICE_UNAVAILABLE' },
    );
    assert.equal(deferred, true);
  } finally {
    coordinator.releaseSlots = origReleaseSlots;
  }
  const waitPrior = await readWait(racePrior.runId);
  assert.equal(waitPrior.waiting_since, null);
  assert.equal(waitPrior.exhausted_at, null);
  assert.equal(waitPrior.waited_seconds, 75);

  await clearQueue();
});

test('2. open breaker writes waiting_since and exhausted_at normally across startRunModelOutageWait, deferTaskForModelOutage, and startHeldModelOutageWaits', async () => {
  await clearQueue();
  await closeBreaker(profileId);
  await closeBreaker(secondProfileId);

  // 2a) startRunModelOutageWait on fresh run and idempotency when already waiting.
  const direct = await seedRun({ jobs: 0 });
  await openBreaker(profileId);
  assert.equal(
    await tx((c) =>
      startRunModelOutageWait(c, {
        projectId: project.id,
        runId: direct.runId,
        profileId,
      }),
    ),
    true,
  );
  const w1 = await readWait(direct.runId);
  assert.ok(w1.waiting_since instanceof Date);
  assert.ok(w1.exhausted_at instanceof Date);
  assert.equal(w1.profile_id, profileId);
  assert.equal(
    Math.round((w1.exhausted_at.getTime() - w1.waiting_since.getTime()) / 1000),
    RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS,
  );
  // Second call while already waiting is a no-op and preserves waiting_since.
  assert.equal(
    await tx((c) =>
      startRunModelOutageWait(c, {
        projectId: project.id,
        runId: direct.runId,
        profileId,
      }),
    ),
    false,
  );
  assert.equal(
    (await readWait(direct.runId)).waiting_since.getTime(),
    w1.waiting_since.getTime(),
  );

  // 2b) Existing closed wait with prior waited_seconds=600 computes remaining allowance accurately.
  const resumed = await seedRun({ jobs: 0 });
  await root.query(
    `INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waiting_since,exhausted_at,waited_seconds)
     VALUES ($1,$2,$3,NULL,NULL,600)`,
    [project.id, resumed.runId, profileId],
  );
  assert.equal(
    await tx((c) =>
      startRunModelOutageWait(c, {
        projectId: project.id,
        runId: resumed.runId,
        profileId,
      }),
    ),
    true,
  );
  const w2 = await readWait(resumed.runId);
  assert.ok(w2.waiting_since instanceof Date);
  assert.equal(
    Math.round((w2.exhausted_at.getTime() - w2.waiting_since.getTime()) / 1000),
    RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS - 600,
  );

  // 2c) deferTaskForModelOutage under open breaker writes waiting_since & exhausted_at.
  await closeBreaker(profileId);
  const deferredRun = await seedRun({ jobs: 1 });
  const lease = await coordinator.claim(scope('p26-open-defer'), 45);
  assert.equal(lease?.task.id, deferredRun.taskIds[0]);
  await openBreaker(profileId);
  assert.equal(
    await deferTaskForModelOutage(
      coordinator,
      scope('p26-open-defer'),
      proofOf(lease),
      { code: 'SERVICE_UNAVAILABLE' },
    ),
    true,
  );
  const w3 = await readWait(deferredRun.runId);
  assert.ok(w3.waiting_since instanceof Date);
  assert.ok(w3.exhausted_at instanceof Date);

  // 2d) startHeldModelOutageWaits under open breaker writes waiting_since & exhausted_at.
  await clearQueue();
  const heldRun = await seedRun({ jobs: 1 });
  assert.equal(await tx((c) => startHeldModelOutageWaits(c, project.id)), 1);
  const w4 = await readWait(heldRun.runId);
  assert.ok(w4.waiting_since instanceof Date);
  assert.ok(w4.exhausted_at instanceof Date);

  await clearQueue();
  await closeBreaker(profileId);
});

test('3. tick reconciliation clears stale closed-breaker, missing-breaker, and terminal-run waits without falsely exhausting 60m limit', async () => {
  await closePriorRuns();
  await closeBreaker(profileId);
  await openBreaker(secondProfileId);

  // 3a) Race-residual row on closed breaker whose exhausted_at ALREADY passed
  // (reproduces P25 #12 427479fc: closed breaker with waiting_since > 60m ago).
  const staleClosed = await seedRun({
    bindingProfileId: profileId,
    jobs: 1,
    availableOffset: "+interval '10 minutes'",
  });
  await root.query(
    `INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waiting_since,exhausted_at,waited_seconds)
     VALUES ($1,$2,$3,clock_timestamp()-interval '65 minutes',clock_timestamp()-interval '5 minutes',120)`,
    [project.id, staleClosed.runId, profileId],
  );

  // 3b) Race-residual row pointing to a profile with NO breaker row at all.
  const absentProfileId = randomUUID();
  const staleMissing = await seedRun({
    bindingProfileId: profileId,
    jobs: 1,
    availableOffset: "+interval '10 minutes'",
  });
  await root.query(
    `INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waiting_since,exhausted_at,waited_seconds)
     VALUES ($1,$2,$3,clock_timestamp()-interval '70 minutes',clock_timestamp()-interval '10 minutes',0)`,
    [project.id, staleMissing.runId, absentProfileId],
  );

  // 3c) Terminal run still carrying waiting_since on an OPEN breaker.
  const terminalOpen = await seedRun({
    bindingProfileId: secondProfileId,
    status: 'completed',
    phase: 'finalize',
    terminationReason: 'normal',
    jobs: 0,
  });
  await root.query(
    `INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waiting_since,exhausted_at,waited_seconds)
     VALUES ($1,$2,$3,clock_timestamp()-interval '2 minutes',clock_timestamp()+interval '58 minutes',30)`,
    [project.id, terminalOpen.runId, secondProfileId],
  );

  // 3d) Legitimate active wait on an OPEN breaker (must NOT be cleared).
  const activeOpen = await seedRun({
    bindingProfileId: secondProfileId,
    jobs: 1,
    availableOffset: "+interval '10 minutes'",
  });
  await root.query(
    `INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waiting_since,exhausted_at,waited_seconds)
     VALUES ($1,$2,$3,clock_timestamp()-interval '2 minutes',clock_timestamp()+interval '58 minutes',30)`,
    [project.id, activeOpen.runId, secondProfileId],
  );

  await coordinator.tick(project.id);

  const staleClosedWait = await readWait(staleClosed.runId);
  assert.equal(staleClosedWait.waiting_since, null);
  assert.equal(staleClosedWait.exhausted_at, null);
  assert.equal(
    staleClosedWait.waited_seconds,
    120,
    'must not charge post-close elapsed time into waited_seconds',
  );

  const staleMissingWait = await readWait(staleMissing.runId);
  assert.equal(staleMissingWait.waiting_since, null);
  assert.equal(staleMissingWait.exhausted_at, null);
  assert.equal(staleMissingWait.waited_seconds, 0);

  const terminalOpenWait = await readWait(terminalOpen.runId);
  assert.equal(terminalOpenWait.waiting_since, null);
  assert.equal(terminalOpenWait.exhausted_at, null);
  assert.equal(terminalOpenWait.waited_seconds, 30);

  const activeOpenWait = await readWait(activeOpen.runId);
  assert.ok(activeOpenWait.waiting_since instanceof Date);
  assert.ok(activeOpenWait.exhausted_at instanceof Date);
  assert.equal(activeOpenWait.waited_seconds, 30);

  // Second direct reconcile call is an idempotent 0-row no-op.
  assert.equal(
    await tx((c) => reconcileStaleModelOutageWaits(c, project.id)),
    0,
  );

  // Verify staleClosed is NOT falsely judged as 60m-exhausted when profileId opens later:
  // 1) Claim gate holds its ready job (would release it if spent=true).
  await clearQueue();
  const checkJobId = randomUUID();
  await root.query(
    `INSERT INTO jobs (id,project_id,run_id,case_id,unique_key,role,status,attempt,document,available_at)
     VALUES ($1,$2,$3,NULL,$4,'executor','queued',1,$5,clock_timestamp()-interval '1 second')`,
    [
      checkJobId,
      project.id,
      staleClosed.runId,
      `p26:recheck:${checkJobId}`,
      {
        id: checkJobId,
        runId: staleClosed.runId,
        role: 'executor',
        caseId: null,
        status: 'queued',
        attempt: 1,
        summary: 'execute',
        elapsedSeconds: 0,
      },
    ],
  );
  await openBreaker(profileId);
  assert.equal(
    await coordinator.claim(scope('p26-recheck-claim'), 45),
    null,
    'open breaker holds the run instead of treating its 60m allowance as spent',
  );

  // 2) Deferring a leased job of staleClosed succeeds and computes remaining ~58m allowance.
  await closeBreaker(profileId);
  const recheckLease = await coordinator.claim(scope('p26-recheck-defer'), 45);
  assert.equal(recheckLease?.task.id, checkJobId);
  await openBreaker(profileId);
  assert.equal(
    await deferTaskForModelOutage(
      coordinator,
      scope('p26-recheck-defer'),
      proofOf(recheckLease),
      { code: 'SERVICE_UNAVAILABLE' },
    ),
    true,
    'run retains remaining outage allowance instead of falsely failing as exhausted',
  );
  const renewedWait = await readWait(staleClosed.runId);
  assert.ok(renewedWait.waiting_since instanceof Date);
  assert.equal(
    Math.round(
      (renewedWait.exhausted_at.getTime() -
        renewedWait.waiting_since.getTime()) /
        1000,
    ),
    RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS - 120,
  );

  await clearQueue();
  await closeBreaker(profileId);
  await closeBreaker(secondProfileId);
});

test('4. finalize() clears residual waiting_since/exhausted_at across completed, cancelled, and failed runs without touching sibling active runs', async () => {
  await closePriorRuns();
  await openBreaker(profileId);

  const completedSeed = await seedRun({
    status: 'running',
    phase: 'execute',
    jobs: 0,
  });
  const cancelledSeed = await seedRun({
    status: 'cancelling',
    phase: 'execute',
    terminationReason: 'user_cancel',
    jobs: 0,
  });
  const failedSeed = await seedRun({
    status: 'running',
    phase: 'execute',
    jobs: 0,
  });
  const siblingActive = await seedRun({
    status: 'running',
    phase: 'execute',
    jobs: 0,
  });

  for (const [runId, waited] of [
    [completedSeed.runId, 60],
    [cancelledSeed.runId, 40],
    [failedSeed.runId, 20],
    [siblingActive.runId, 15],
  ]) {
    await root.query(
      `INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waiting_since,exhausted_at,waited_seconds)
       VALUES ($1,$2,$3,clock_timestamp()-interval '5 minutes',clock_timestamp()+interval '55 minutes',$4)`,
      [project.id, runId, profileId, waited],
    );
  }

  await tx(async (client) => {
    const completedRun = await runDTO(client, project.id, completedSeed.runId);
    await coordinator.finalize(client, completedRun, 'normal', 'completed');

    const cancelledRun = await runDTO(client, project.id, cancelledSeed.runId);
    await coordinator.finalize(
      client,
      cancelledRun,
      'user_cancel',
      'cancelled',
    );

    const failedRun = await runDTO(client, project.id, failedSeed.runId);
    await coordinator.finalize(client, failedRun, 'setup_failure', 'completed');
  });

  const statuses = (
    await root.query('SELECT id, status FROM runs WHERE id = ANY($1::uuid[])', [
      [completedSeed.runId, cancelledSeed.runId, failedSeed.runId],
    ])
  ).rows;
  const byId = Object.fromEntries(statuses.map((r) => [r.id, r.status]));
  assert.equal(byId[completedSeed.runId], 'completed');
  assert.equal(byId[cancelledSeed.runId], 'cancelled');
  assert.equal(byId[failedSeed.runId], 'failed');

  for (const [runId, expectedWaited] of [
    [completedSeed.runId, 60],
    [cancelledSeed.runId, 40],
    [failedSeed.runId, 20],
  ]) {
    const row = await readWait(runId);
    assert.equal(row.waiting_since, null);
    assert.equal(row.exhausted_at, null);
    assert.equal(row.waited_seconds, expectedWaited);
  }

  const siblingWait = await readWait(siblingActive.runId);
  assert.ok(
    siblingWait.waiting_since instanceof Date,
    'finalize() only clears its own run_id',
  );
  assert.ok(siblingWait.exhausted_at instanceof Date);
  assert.equal(siblingWait.waited_seconds, 15);

  await closeBreaker(profileId);
});
