// P33 scoped final-valid-verdict query equivalence, RLS visibility, and plan
// checks against a disposable PostgreSQL 18 only (scripts/test-pg.mjs).
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import {
  AccountsRepository,
  Database,
  ProjectRepository,
  migrate,
} from '../dist/index.js';

const pg = createRequire(new URL('../package.json', import.meta.url))('pg');
const connection =
  process.env.LOCALQA_TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!connection) throw new Error('LOCALQA_TEST_DATABASE_URL is required');
const baseConfig = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/report.sample.json', import.meta.url),
    'utf8',
  ),
).run.effectiveConfig;
const randomPass = () => 'Aa1-' + randomBytes(12).toString('hex');
const asActor = (user) => ({ userId: user.id });
const CASE_HASH = 'b'.repeat(64);

let root;
let db;
let projects;
let admin;
let viewer;
let outsider;
let projectA;
let projectB;
let runA;
let runB;
let mainClient;

const oldViewQuery = `
  SELECT c.id AS case_id,v.id AS verdict_id,v.attempt_id,
         v.document->>'status' AS status,
         src.role AS source_role,src.document->>'summary' AS source_stage
    FROM run_cases c
    LEFT JOIN final_valid_verdicts v
      ON v.project_id=c.project_id AND v.case_id=c.id
    LEFT JOIN case_attempts a
      ON a.project_id=v.project_id AND a.id=v.attempt_id
    LEFT JOIN jobs src
      ON src.project_id=a.project_id AND src.id=a.task_id
   WHERE c.project_id=$1 AND c.run_id=$2
   ORDER BY c.id`;
const lateralQuery = `
  SELECT c.id AS case_id,v.id AS verdict_id,v.attempt_id,
         v.document->>'status' AS status,v.source_role,v.source_stage
    FROM run_cases c
    LEFT JOIN LATERAL (
      SELECT verdict.id,verdict.attempt_id,verdict.document,
             latest.role AS source_role,latest.source_stage
        FROM (
          SELECT a.id AS attempt_id,j.role,j.document->>'summary' AS source_stage
            FROM case_attempts a
            JOIN jobs j ON j.project_id=a.project_id AND j.id=a.task_id
           WHERE a.project_id=c.project_id AND a.run_id=c.run_id
             AND a.case_id=c.id AND j.role<>'reproducer'
           ORDER BY a.attempt_number DESC
           LIMIT 1
        ) latest
        JOIN verdicts verdict
          ON verdict.project_id=c.project_id
         AND verdict.case_id=c.id
         AND verdict.attempt_id=latest.attempt_id
         AND verdict.valid
       WHERE NOT EXISTS (
         SELECT 1 FROM verdict_invalidations i
          WHERE i.project_id=verdict.project_id AND i.verdict_id=verdict.id
       )
    ) v ON TRUE
   WHERE c.project_id=$1 AND c.run_id=$2
   ORDER BY c.id`;

async function createRun(projectId, status = 'running') {
  const id = randomUUID();
  await root.query(
    `INSERT INTO runs(
       id,project_id,creator_id,display_url,status,phase,completion,
       termination_reason,context_version,version,effective_config,budget_used,
       execution_mode
     ) VALUES($1,$2,$3,'https://p33.invalid/',$4,'execute',
              CASE WHEN $4='completed' THEN 'complete' ELSE 'none' END,
              CASE WHEN $4='completed' THEN 'normal' ELSE NULL END,
              1,1,$5,$6,'smoke')`,
    [
      id,
      projectId,
      admin.userId,
      status,
      baseConfig,
      {
        activeSeconds: 0,
        actions: 0,
        modelCalls: 0,
        reproductions: 0,
        totalTokens: 0,
      },
    ],
  );
  return id;
}

async function addCase(projectId, runId, id = randomUUID()) {
  await root.query(
    `INSERT INTO run_cases(id,project_id,run_id,document,criteria_hash)
     VALUES($1,$2,$3,$4,$5)`,
    [
      id,
      projectId,
      runId,
      {
        id,
        projectId,
        runId,
        version: 1,
        title: 'P33 verdict case',
        summary: 'latest execution result',
        preconditions: [],
        outline: [],
        criteria: [],
      },
      CASE_HASH,
    ],
  );
  return id;
}

async function addAttempt(
  projectId,
  runId,
  caseId,
  {
    role = 'executor',
    status = 'blocked',
    attemptNumber,
    withVerdict = true,
    reasonCode = 'P33_BLOCKED',
  } = {},
) {
  const taskId = randomUUID();
  const attemptId = randomUUID();
  const verdictId = randomUUID();
  const number =
    attemptNumber ??
    (
      await root.query(
        'SELECT COALESCE(max(attempt_number),0)::int+1 AS n FROM case_attempts WHERE case_id=$1',
        [caseId],
      )
    ).rows[0].n;
  await root.query(
    `INSERT INTO jobs(
       id,project_id,run_id,case_id,unique_key,role,status,attempt,document,
       worker_id,lease_until,fencing_token
     ) VALUES($1,$2,$3,$4,$5,$6,'running',1,$7,'p33-fixture',
              clock_timestamp()+interval '1 day',1)`,
    [
      taskId,
      projectId,
      runId,
      caseId,
      `p33:${taskId}`,
      role,
      {
        id: taskId,
        runId,
        role,
        caseId,
        status: 'running',
        attempt: 1,
        summary: role,
      },
    ],
  );
  await root.query(
    `INSERT INTO case_attempts(
       id,project_id,run_id,case_id,task_id,attempt_number,status,context_id,
       started_at,finished_at
     ) VALUES($1,$2,$3,$4,$5,$6,'completed',$7,clock_timestamp(),clock_timestamp())`,
    [attemptId, projectId, runId, caseId, taskId, number, randomUUID()],
  );
  if (withVerdict) {
    const criterionResults =
      status === 'issue_found'
        ? [{ criterionId: 'p33.failed', result: 'failed', evidenceRefs: [] }]
        : [];
    await root.query(
      `INSERT INTO verdicts(
         id,project_id,case_id,attempt_id,document,payload_hash,fencing_token,valid
       ) VALUES($1,$2,$3,$4,$5,$6,1,true)`,
      [
        verdictId,
        projectId,
        caseId,
        attemptId,
        {
          id: verdictId,
          caseId,
          attemptId,
          status,
          reasonCode,
          criterionResults,
        },
        'a'.repeat(64),
      ],
    );
  }
  return { taskId, attemptId, verdictId, attemptNumber: number };
}

async function compareRun(runId, actor = viewer) {
  const params = [projectA.id, runId];
  const oldRows = await db.actor(asActor(actor), (client) =>
    client.query(oldViewQuery, params),
  );
  const newRows = await db.actor(asActor(actor), (client) =>
    client.query(lateralQuery, params),
  );
  assert.deepEqual(newRows.rows, oldRows.rows);
  return newRows.rows;
}

async function statSnapshot() {
  await root.query('SELECT pg_stat_force_next_flush()');
  await root.query('SELECT pg_stat_clear_snapshot()');
  return (
    await root.query(
      `SELECT seq_scan,idx_scan
         FROM pg_stat_user_tables
        WHERE schemaname='public' AND relname='run_deletions'`,
    )
  ).rows[0];
}

function probes(beforeStats, afterStats) {
  return (
    Number(afterStats.seq_scan - beforeStats.seq_scan) +
    Number(afterStats.idx_scan - beforeStats.idx_scan)
  );
}

before(async () => {
  await migrate(connection);
  root = new pg.Pool({ connectionString: connection, max: 4 });
  db = new Database(connection);
  projects = new ProjectRepository(db);
  const accounts = new AccountsRepository(db);
  const boot = await accounts.bootstrap({
    email: 'admin@p33.test',
    displayName: 'P33 Admin',
    password: randomPass(),
  });
  admin = { userId: boot.id };
  [viewer, outsider] = await Promise.all(
    ['viewer@p33.test', 'outsider@p33.test'].map(async (email) =>
      accounts
        .create(admin, {
          email,
          displayName: 'P33 ' + email,
          password: randomPass(),
        })
        .then((user) => ({ ...user, userId: user.id })),
    ),
  );
  const a = await projects.create(admin, { name: 'P33 Project A' });
  const b = await projects.create(admin, { name: 'P33 Project B' });
  await projects.replaceMembers(admin, a.id, {
    expectedVersion: a.version,
    members: [
      { userId: admin.userId, role: 'owner' },
      { userId: viewer.userId, role: 'viewer' },
    ],
  });
  await projects.replaceMembers(admin, b.id, {
    expectedVersion: b.version,
    members: [{ userId: admin.userId, role: 'owner' }],
  });
  projectA = a;
  projectB = b;
  runA = await createRun(projectA.id);
  runB = await createRun(projectB.id);
  mainClient = await root.connect();
});

after(async () => {
  mainClient?.release();
  await db?.close();
  await root?.end();
});

test('061 LATERAL results match the compatibility view across retries, reproducers, invalidations, and RLS', async () => {
  const latestCase = await addCase(projectA.id, runA);
  await addAttempt(projectA.id, runA, latestCase, { status: 'blocked' });
  await addAttempt(projectA.id, runA, latestCase, {
    status: 'issue_found',
    reasonCode: 'LATEST_ISSUE',
  });

  const noVerdictRetry = await addCase(projectA.id, runA);
  await addAttempt(projectA.id, runA, noVerdictRetry, { status: 'blocked' });
  await addAttempt(projectA.id, runA, noVerdictRetry, { withVerdict: false });

  const reproducerDoesNotSupersede = await addCase(projectA.id, runA);
  await addAttempt(projectA.id, runA, reproducerDoesNotSupersede, {
    status: 'blocked',
  });
  await addAttempt(projectA.id, runA, reproducerDoesNotSupersede, {
    role: 'reproducer',
    status: 'issue_found',
  });

  const invalidated = await addCase(projectA.id, runA);
  const invalidatedAttempt = await addAttempt(projectA.id, runA, invalidated, {
    status: 'blocked',
  });
  await root.query(
    'INSERT INTO verdict_invalidations(project_id,verdict_id,reason) VALUES($1,$2,$3)',
    [projectA.id, invalidatedAttempt.verdictId, 'p33 equivalence fixture'],
  );

  const noAttempt = await addCase(projectA.id, runA);
  const rows = await compareRun(runA);
  const byCase = new Map(rows.map((row) => [row.case_id, row]));
  assert.equal(byCase.get(latestCase).status, 'issue_found');
  assert.equal(byCase.get(noVerdictRetry).verdict_id, null);
  assert.equal(byCase.get(reproducerDoesNotSupersede).status, 'blocked');
  assert.equal(byCase.get(reproducerDoesNotSupersede).source_role, 'executor');
  assert.equal(byCase.get(invalidated).verdict_id, null);
  assert.equal(byCase.get(noAttempt).verdict_id, null);
  const expectedStats = {
    cases: rows.length,
    passed: rows.filter((row) => row.status === 'passed').length,
    issues: rows.filter((row) => row.status === 'issue_found').length,
    blocked: rows.filter((row) => row.status === 'blocked').length,
    findings: 0,
  };
  const stats = await db.actor(asActor(viewer), (client) =>
    client.query('SELECT * FROM public.run_stats($1,$2::uuid[])', [
      projectA.id,
      [runA],
    ]),
  );
  const { run_id: statsRunId, ...actualStats } = stats.rows[0];
  assert.equal(statsRunId, runA);
  assert.deepEqual(actualStats, expectedStats);
  const outsiderStats = await db.actor(asActor(outsider), (client) =>
    client.query('SELECT * FROM public.run_stats($1,$2::uuid[])', [
      projectA.id,
      [runA],
    ]),
  );
  assert.deepEqual(outsiderStats.rows, []);
  const crossProjectStats = await db.actor(asActor(viewer), (client) =>
    client.query('SELECT * FROM public.run_stats($1,$2::uuid[])', [
      projectB.id,
      [runB],
    ]),
  );
  assert.deepEqual(crossProjectStats.rows, []);

  // Project B members and unscoped actors cannot probe project A's run. Worker
  // visibility stays scoped to the worker's configured project.
  const outsiderRows = await db.actor(asActor(outsider), (client) =>
    client.query(lateralQuery, [projectA.id, runA]),
  );
  assert.deepEqual(outsiderRows.rows, []);
  const crossProjectActor = await db.actor(asActor(viewer), (client) =>
    client.query(lateralQuery, [projectB.id, runB]),
  );
  assert.deepEqual(crossProjectActor.rows, []);
  const crossProjectWorker = await db.worker(
    { projectId: projectB.id, workerId: 'p33-cross-project' },
    (client) => client.query(lateralQuery, [projectA.id, runA]),
  );
  assert.deepEqual(crossProjectWorker.rows, []);

  // Deletion remains invisible to project members but, like the existing worker
  // RLS policies, remains visible to a worker scoped to that project.
  const deletedRun = await createRun(projectA.id);
  const deletedCase = await addCase(projectA.id, deletedRun);
  await addAttempt(projectA.id, deletedRun, deletedCase, { status: 'blocked' });
  await root.query(
    "UPDATE runs SET status='completed',completion='complete',termination_reason='normal',version=version+1 WHERE id=$1",
    [deletedRun],
  );
  await root.query(
    'INSERT INTO run_deletions(project_id,run_id,deleted_by) VALUES($1,$2,$3)',
    [projectA.id, deletedRun, admin.userId],
  );
  const memberNew = await db.actor(asActor(viewer), (client) =>
    client.query(lateralQuery, [projectA.id, deletedRun]),
  );
  const memberOldView = await db.actor(asActor(viewer), (client) =>
    client.query(
      'SELECT * FROM final_valid_verdicts WHERE project_id=$1 AND case_id=$2',
      [projectA.id, deletedCase],
    ),
  );
  assert.deepEqual(memberNew.rows, []);
  assert.deepEqual(memberOldView.rows, []);
  const hiddenMemberStats = await db.actor(asActor(viewer), (client) =>
    client.query('SELECT * FROM public.run_stats($1,$2::uuid[])', [
      projectA.id,
      [deletedRun],
    ]),
  );
  assert.deepEqual(hiddenMemberStats.rows, []);
  const workerNew = await db.worker(
    { projectId: projectA.id, workerId: 'p33-deleted-run' },
    (client) => client.query(lateralQuery, [projectA.id, deletedRun]),
  );
  const workerOld = await db.worker(
    { projectId: projectA.id, workerId: 'p33-deleted-run' },
    (client) =>
      client.query(
        'SELECT * FROM final_valid_verdicts WHERE project_id=$1 AND case_id=$2',
        [projectA.id, deletedCase],
      ),
  );
  assert.deepEqual(
    workerNew.rows.map(({ case_id }) => case_id),
    [deletedCase],
  );
  assert.equal(workerOld.rows.length, 1);
  const deletedWorkerStats = await db.worker(
    { projectId: projectA.id, workerId: 'p33-deleted-run' },
    (client) =>
      client.query('SELECT * FROM public.run_stats($1,$2::uuid[])', [
        projectA.id,
        [deletedRun],
      ]),
  );
  assert.deepEqual(deletedWorkerStats.rows, [
    {
      run_id: deletedRun,
      cases: 1,
      passed: 0,
      issues: 0,
      blocked: 1,
      findings: 0,
    },
  ]);
});

test(
  '061 query plans use scoped indexes and reduce run_deletions policy probes',
  { timeout: 300_000 },
  async () => {
    // Populate unrelated run history so the legacy project-wide DISTINCT ON view
    // has substantially more work than the selected run. Add tombstones to make
    // run_visible() use the existing (project_id,run_id) primary-key index.
    for (let runIndex = 0; runIndex < 10; runIndex += 1) {
      const otherRun = await createRun(projectA.id);
      await seedVolumeRun(otherRun, 250);
    }
    await seedVolumeRun(runA, 250);
    await mainClient.query(
      'ANALYZE run_cases, case_attempts, verdicts, jobs, run_deletions',
    );
    const tombstones = await root.query(
      `WITH deleted AS (
       INSERT INTO runs(id,project_id,creator_id,display_url,status,phase,completion,
                        termination_reason,context_version,version,effective_config,budget_used,execution_mode)
       SELECT gen_random_uuid(),$1,$2,'https://p33.invalid/','completed','execute','complete',
              'normal',1,1,$3,$4,'smoke'
         FROM generate_series(1,1500)
       RETURNING project_id,id
     )
     INSERT INTO run_deletions(project_id,run_id,deleted_by)
       SELECT project_id,id,$2 FROM deleted`,
      [
        projectA.id,
        admin.userId,
        baseConfig,
        {
          activeSeconds: 0,
          actions: 0,
          modelCalls: 0,
          reproductions: 0,
          totalTokens: 0,
        },
      ],
    );
    assert.ok((tombstones.rowCount ?? 0) >= 1500);
    await mainClient.query('ANALYZE run_deletions');

    const explainOld = await db.actor(asActor(viewer), async (client) =>
      (
        await client.query(
          'EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ' + oldViewQuery,
          [projectA.id, runA],
        )
      ).rows
        .map((row) => row['QUERY PLAN'])
        .join('\n'),
    );
    const explainNew = await db.actor(asActor(viewer), async (client) =>
      (
        await client.query(
          'EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ' + lateralQuery,
          [projectA.id, runA],
        )
      ).rows
        .map((row) => row['QUERY PLAN'])
        .join('\n'),
    );
    assert.doesNotMatch(
      explainNew,
      /Seq Scan on (?:public\.)?(?:run_cases|verdicts|case_attempts|jobs|run_deletions)\b/i,
      'scoped query must not sequentially scan the large verdict/attempt/job/tombstone tables',
    );
    assert.match(
      explainNew,
      /case_attempts_project_case_latest|case_attempts_case_no/,
    );
    assert.match(
      explainNew,
      /verdicts_project_case_valid|verdicts_attempt_id_key/,
    );

    await root.query(
      "SELECT pg_stat_reset_single_table_counters('public.run_deletions'::regclass)",
    );
    await db.actor(asActor(viewer), (client) =>
      client.query(oldViewQuery, [projectA.id, runA]),
    );
    const oldCounters = await statSnapshot();
    const oldPolicyProbes = probes({ seq_scan: 0, idx_scan: 0 }, oldCounters);

    await root.query(
      "SELECT pg_stat_reset_single_table_counters('public.run_deletions'::regclass)",
    );
    await db.actor(asActor(viewer), (client) =>
      client.query(lateralQuery, [projectA.id, runA]),
    );
    const newCounters = await statSnapshot();
    const newPolicyProbes = probes({ seq_scan: 0, idx_scan: 0 }, newCounters);
    assert.ok(
      oldPolicyProbes > 100,
      `legacy run_deletions probes=${oldPolicyProbes}`,
    );
    assert.ok(
      oldPolicyProbes > newPolicyProbes * 2,
      `expected scoped LATERAL to reduce run_deletions probes: legacy=${oldPolicyProbes}, scoped=${newPolicyProbes}`,
    );
    console.log(
      `P33 run_deletions probe comparison: legacy=${oldPolicyProbes}, scoped=${newPolicyProbes}; EXPLAIN ANALYZE legacy:\n${explainOld}\nscoped:\n${explainNew}`,
    );
  },
);

async function seedVolumeRun(runId, count) {
  await mainClient.query('DROP TABLE IF EXISTS pg_temp.p33_seed_ids');
  await mainClient.query(
    `CREATE TEMP TABLE p33_seed_ids ON COMMIT PRESERVE ROWS AS
     SELECT gen_random_uuid() AS case_id,gen_random_uuid() AS task_id,
            gen_random_uuid() AS attempt_id,gen_random_uuid() AS verdict_id
       FROM generate_series(1,$1::integer)`,
    [count],
  );
  await mainClient.query(
    `INSERT INTO run_cases(id,project_id,run_id,document,criteria_hash)
     SELECT case_id,$1::uuid,$2::uuid,
            jsonb_build_object('id',case_id,'projectId',$1::uuid,'runId',$2::uuid,'version',1,
              'title','P33 volume','summary','volume','preconditions','[]'::jsonb,
              'outline','[]'::jsonb,'criteria','[]'::jsonb),$3
       FROM pg_temp.p33_seed_ids`,
    [projectA.id, runId, CASE_HASH],
  );
  await mainClient.query(
    `INSERT INTO jobs(id,project_id,run_id,case_id,unique_key,role,status,attempt,
                      document,worker_id,lease_until,fencing_token)
     SELECT seed.task_id,$1::uuid,$2::uuid,seed.case_id,'p33:'||seed.task_id::text,'executor',
            'running',1,jsonb_build_object('id',seed.task_id,'runId',$2::uuid,
              'role','executor','caseId',seed.case_id,'status','running',
              'attempt',1,'summary','executor'),'p33-volume',
            clock_timestamp()+interval '1 day',1
       FROM pg_temp.p33_seed_ids seed`,
    [projectA.id, runId],
  );
  await mainClient.query(
    `INSERT INTO case_attempts(id,project_id,run_id,case_id,task_id,attempt_number,
                               status,context_id,started_at,finished_at)
     SELECT attempt_id,$1,$2,case_id,task_id,1,'completed',gen_random_uuid(),
            clock_timestamp(),clock_timestamp()
       FROM pg_temp.p33_seed_ids`,
    [projectA.id, runId],
  );
  await mainClient.query(
    `INSERT INTO verdicts(id,project_id,case_id,attempt_id,document,payload_hash,
                          fencing_token,valid)
     SELECT verdict_id,$1,case_id,attempt_id,
            jsonb_build_object('id',verdict_id,'caseId',case_id,'attemptId',attempt_id,
              'status','blocked','reasonCode','P33_VOLUME','criterionResults','[]'::jsonb),
            repeat('a',64),1,true
       FROM pg_temp.p33_seed_ids`,
    [projectA.id],
  );
}
