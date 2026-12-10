// P33/P35 scoped final-valid-verdict & case-record query equivalence,
// 062 RLS security matrix, plan/probe measurements, and P31 index checks
// against a disposable PostgreSQL 18 only (scripts/test-pg.mjs).
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import {
  AccountsRepository,
  Database,
  ProjectRepository,
  RunRepository,
  StorageError,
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
const asActor = (user) => ({ userId: user.userId ?? user.id });
const CASE_HASH = 'b'.repeat(64);
const STAT_TABLES = [
  'run_deletions',
  'run_cases',
  'case_attempts',
  'verdicts',
  'jobs',
];

let root;
let db;
let projects;
let runsRepo;
let admin;
let owner;
let operator;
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
const scopedVerdictsQuery =
  'SELECT id, project_id, run_id, case_id, attempt_id, document FROM public.run_final_valid_verdicts($1, $2)';
const scopedRecordsQuery =
  'SELECT id, project_id, run_id, definition, verdict, outcome FROM public.run_case_records($1, $2)';
const runStatsQuery = 'SELECT * FROM public.run_stats($1, $2::uuid[])';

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

async function createAuthProfileFixture(projectId) {
  const authProfileId = randomUUID();
  await mainClient.query('BEGIN');
  try {
    await mainClient.query(
      'INSERT INTO auth_profiles(id,project_id,version) VALUES($1,$2,1)',
      [authProfileId, projectId],
    );
    await mainClient.query(
      `INSERT INTO auth_profile_versions(project_id,auth_profile_id,version,document)
       VALUES($1,$2,1,$3::jsonb)`,
      [
        projectId,
        authProfileId,
        JSON.stringify({ id: authProfileId, projectId, version: 1 }),
      ],
    );
    await mainClient.query('COMMIT');
  } catch (error) {
    await mainClient.query('ROLLBACK');
    throw error;
  }
  return authProfileId;
}

async function seedFullRunFixtures(
  projectId,
  runId,
  scheduleId,
  authProfileId,
  { localKey, scheduledAt },
) {
  const caseId = await addCase(projectId, runId);
  const { taskId, attemptId, verdictId } = await addAttempt(
    projectId,
    runId,
    caseId,
    { status: 'passed', reasonCode: 'P35_PASSED' },
  );
  await root.query(
    `INSERT INTO run_budgets(project_id,run_id,limits,used,reserved)
     VALUES($1,$2,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb)
     ON CONFLICT (run_id) DO NOTHING`,
    [projectId, runId],
  );
  const actionResId = randomUUID();
  const modelResId = randomUUID();
  await root.query(
    `INSERT INTO budget_reservations(
       id,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,status
     ) VALUES
       ($1,$2,$3,$4,$5,1,'action','{}'::jsonb,'reserved'),
       ($6,$2,$3,$4,$7,1,'model','{}'::jsonb,'reserved')`,
    [
      actionResId,
      projectId,
      runId,
      taskId,
      randomUUID(),
      modelResId,
      randomUUID(),
    ],
  );
  await root.query(
    `INSERT INTO run_auth_scopes(
       project_id,run_id,auth_profile_id,auth_profile_version,context_version,auth_epoch,status
     ) VALUES($1,$2,$3,1,1,1,'initializing')`,
    [projectId, runId, authProfileId],
  );
  const authSessionId = randomUUID();
  await root.query(
    `INSERT INTO auth_execution_sessions(
       id,project_id,run_id,task_id,worker_id,fencing_token,context_version,context_id,
       auth_profile_id,auth_profile_version,auth_epoch,purpose,status,expires_at
     ) VALUES($1,$2,$3,$4,'p35-fixture',1,1,$5,$6,1,1,'initializer','active',
              clock_timestamp()+interval '1 hour')`,
    [authSessionId, projectId, runId, taskId, randomUUID(), authProfileId],
  );
  const publicIntentId = randomUUID();
  const privateIntentId = randomUUID();
  await root.query(
    `INSERT INTO action_intents(
       id,project_id,run_id,task_id,fencing_token,context_version,reservation_id,
       tool_call,outcome,auth_session_id,auth_epoch
     ) VALUES
       ($1,$2,$3,$4,1,1,$5,'{"name":"navigate"}'::jsonb,'succeeded',NULL,NULL),
       ($6,$2,$3,$4,1,1,$5,'{"name":"fill"}'::jsonb,'succeeded',$7,1)`,
    [
      publicIntentId,
      projectId,
      runId,
      taskId,
      actionResId,
      privateIntentId,
      authSessionId,
    ],
  );
  const occurrenceId = randomUUID();
  await root.query(
    `INSERT INTO schedule_occurrences(
       id,project_id,schedule_id,scheduled_at,scheduled_local,run_id,status
     ) VALUES($1,$2,$3,$4,$5,$6,'started')`,
    [occurrenceId, projectId, scheduleId, scheduledAt, localKey, runId],
  );
  const modelRequestId = randomUUID();
  await root.query(
    `INSERT INTO model_requests(
       request_id,project_id,run_id,task_id,fencing_token,reservation_id,status,redacted_diagnostic
     ) VALUES($1,$2,$3,$4,1,$5,'completed','{}'::jsonb)`,
    [modelRequestId, projectId, runId, taskId, modelResId],
  );
  const inputRequestId = randomUUID();
  await root.query(
    `INSERT INTO input_requests(id,project_id,run_id,version,document)
     VALUES($1,$2,$3,1,'{"status":"pending","prompt":"p35 fixture"}'::jsonb)`,
    [inputRequestId, projectId, runId],
  );
  await root.query(
    `INSERT INTO run_sessions(project_id,run_id,document)
     VALUES($1,$2,'{"title":"p35 fixture"}'::jsonb)`,
    [projectId, runId],
  );
  await root.query(
    `INSERT INTO notification_deliveries(project_id,run_id,event,ref,status)
     VALUES($1,$2,'run.finished',$3,'sent')`,
    [projectId, runId, `p35:${runId}`],
  );
  return {
    caseId,
    taskId,
    attemptId,
    verdictId,
    actionResId,
    modelResId,
    authSessionId,
    publicIntentId,
    privateIntentId,
    occurrenceId,
    modelRequestId,
    inputRequestId,
  };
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

// Read cumulative table + index scan counters on the dedicated single root
// connection after clearing its stats snapshot so before/after deltas observe
// flushed counters immediately without cross-connection lag.
async function statSnapshot(tables = STAT_TABLES) {
  await mainClient.query('SELECT pg_stat_clear_snapshot()');
  const [tableRes, indexRes] = await Promise.all([
    mainClient.query(
      `SELECT relname,
              COALESCE(seq_scan, 0)::bigint AS seq_scan,
              COALESCE(idx_scan, 0)::bigint AS idx_scan
         FROM pg_stat_user_tables
        WHERE schemaname = 'public'
          AND relname = ANY($1::text[])`,
      [tables],
    ),
    mainClient.query(
      `SELECT indexrelname,
              COALESCE(idx_scan, 0)::bigint AS idx_scan
         FROM pg_stat_user_indexes
        WHERE schemaname = 'public'
          AND relname = ANY($1::text[])`,
      [tables],
    ),
  ]);
  const byTable = Object.fromEntries(
    tableRes.rows.map((row) => [
      row.relname,
      {
        seq_scan: Number(row.seq_scan),
        idx_scan: Number(row.idx_scan),
      },
    ]),
  );
  const byIndex = Object.fromEntries(
    indexRes.rows.map((row) => [row.indexrelname, Number(row.idx_scan)]),
  );
  return { byTable, byIndex };
}

function tableProbes(beforeStats, afterStats, relname = 'run_deletions') {
  const before = beforeStats.byTable[relname] ?? { seq_scan: 0, idx_scan: 0 };
  const after = afterStats.byTable[relname] ?? { seq_scan: 0, idx_scan: 0 };
  return after.seq_scan - before.seq_scan + (after.idx_scan - before.idx_scan);
}

function tableSeqDelta(beforeStats, afterStats, relname) {
  const before = beforeStats.byTable[relname]?.seq_scan ?? 0;
  const after = afterStats.byTable[relname]?.seq_scan ?? 0;
  return after - before;
}

function indexScanDelta(beforeStats, afterStats, indexName) {
  const before = beforeStats.byIndex[indexName] ?? 0;
  const after = afterStats.byIndex[indexName] ?? 0;
  return after - before;
}

function parseExplainMetrics(explainText) {
  const execTimeMatch = explainText.match(/Execution Time:\s*([0-9.]+)\s*ms/i);
  const executionMs = execTimeMatch ? Number(execTimeMatch[1]) : NaN;
  const execSection = explainText.split(/\nPlanning(?::| Time:)/)[0] ?? '';
  const rootLines = [];
  for (const line of execSection.split('\n')) {
    if (/^\s*->/.test(line)) break;
    rootLines.push(line);
  }
  const bufLine =
    rootLines.join('\n').match(/Buffers:\s*shared[^\n]*/)?.[0] ?? '';
  const hitMatch = bufLine.match(/\bhit=(\d+)/);
  const readMatch = bufLine.match(/\bread=(\d+)/);
  const sharedHit = hitMatch ? Number(hitMatch[1]) : 0;
  const sharedRead = readMatch ? Number(readMatch[1]) : 0;
  return {
    executionMs,
    sharedHit,
    sharedRead,
    sharedTotal: sharedHit + sharedRead,
  };
}

// Run a target query on a dedicated single-connection pool and flush that exact
// backend's cumulative stats before commit, yielding exact before/after deltas
// and warm EXPLAIN (ANALYZE, BUFFERS) metrics.
async function measureQuery(runTx, sql, params, tables = STAT_TABLES) {
  // Warm up caches and flush warmup stats on the same backend.
  await runTx(async (client) => {
    await client.query(sql, params);
    await client.query('SELECT pg_stat_force_next_flush()');
  });

  const beforeStats = await statSnapshot(tables);
  const result = await runTx(async (client) => {
    const res = await client.query(sql, params);
    await client.query('SELECT pg_stat_force_next_flush()');
    return res;
  });
  const afterStats = await statSnapshot(tables);

  const explain = await runTx(async (client) => {
    const res = await client.query(
      'EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ' + sql,
      params,
    );
    await client.query('SELECT pg_stat_force_next_flush()');
    return res.rows.map((row) => row['QUERY PLAN']).join('\n');
  });

  return {
    rows: result.rows,
    beforeStats,
    afterStats,
    probes: tableProbes(beforeStats, afterStats, 'run_deletions'),
    explain,
    metrics: parseExplainMetrics(explain),
  };
}

before(async () => {
  await migrate(connection);
  root = new pg.Pool({ connectionString: connection, max: 4 });
  db = new Database(connection);
  projects = new ProjectRepository(db);
  runsRepo = new RunRepository(db, undefined);
  const accounts = new AccountsRepository(db);
  const boot = await accounts.bootstrap({
    email: 'admin@p33.test',
    displayName: 'P33 Admin',
    password: randomPass(),
  });
  admin = { userId: boot.id };
  [owner, operator, viewer, outsider] = await Promise.all(
    [
      'owner@p33.test',
      'operator@p33.test',
      'viewer@p33.test',
      'outsider@p33.test',
    ].map(async (email) =>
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

  // Verify 062 SECURITY DEFINER scoped functions & RunRepository.summary match 100%.
  const scopedVerdicts = await db.actor(asActor(viewer), (client) =>
    client.query(scopedVerdictsQuery, [projectA.id, runA]),
  );
  assert.deepEqual(
    scopedVerdicts.rows.map((row) => ({
      case_id: row.case_id,
      verdict_id: row.id,
      attempt_id: row.attempt_id,
      project_id: row.project_id,
      run_id: row.run_id,
      status: row.document.status,
    })),
    rows
      .filter((row) => row.verdict_id !== null)
      .map((row) => ({
        case_id: row.case_id,
        verdict_id: row.verdict_id,
        attempt_id: row.attempt_id,
        project_id: projectA.id,
        run_id: runA,
        status: row.status,
      })),
  );
  const scopedVerdictsSubset = await db.actor(asActor(viewer), (client) =>
    client.query(
      "SELECT case_id, document->>'status' AS status FROM public.run_final_valid_verdicts($1, $2, $3::uuid[])",
      [projectA.id, runA, [latestCase, noAttempt]],
    ),
  );
  assert.deepEqual(scopedVerdictsSubset.rows, [
    { case_id: latestCase, status: 'issue_found' },
  ]);

  const scopedRecords = await db.actor(asActor(viewer), (client) =>
    client.query(scopedRecordsQuery, [projectA.id, runA]),
  );
  const recordByCase = new Map(scopedRecords.rows.map((row) => [row.id, row]));
  assert.equal(scopedRecords.rows.length, rows.length);
  assert.equal(recordByCase.get(latestCase).outcome, 'issue_found');
  assert.equal(recordByCase.get(latestCase).verdict.status, 'issue_found');
  assert.equal(recordByCase.get(noVerdictRetry).outcome, 'inconclusive');
  assert.equal(recordByCase.get(noVerdictRetry).verdict, null);
  assert.equal(recordByCase.get(reproducerDoesNotSupersede).outcome, 'blocked');
  assert.equal(recordByCase.get(invalidated).outcome, 'inconclusive');
  assert.equal(recordByCase.get(invalidated).verdict, null);
  assert.equal(recordByCase.get(noAttempt).outcome, 'not_run');
  assert.equal(recordByCase.get(noAttempt).verdict, null);

  const scopedRecordsSubset = await db.actor(asActor(viewer), (client) =>
    client.query(
      'SELECT id, outcome FROM public.run_case_records($1, $2, $3::uuid[])',
      [projectA.id, runA, [noAttempt, latestCase]],
    ),
  );
  assert.deepEqual(
    scopedRecordsSubset.rows.map((r) => r.id),
    [noAttempt, latestCase].sort(),
  );

  const summary = await runsRepo.summary(asActor(viewer), projectA.id, runA);
  assert.deepEqual(summary, {
    planned: 5,
    passed: 0,
    issueFound: 1,
    blocked: 1,
    inconclusive: 2,
    notRun: 1,
    evaluated: 1,
    attempted: 4,
    passRate: 0,
    attemptRate: 0.8,
  });

  const expectedStats = {
    cases: rows.length,
    passed: rows.filter((row) => row.status === 'passed').length,
    issues: rows.filter((row) => row.status === 'issue_found').length,
    blocked: rows.filter((row) => row.status === 'blocked').length,
    findings: 0,
  };
  const stats = await db.actor(asActor(viewer), (client) =>
    client.query(runStatsQuery, [projectA.id, [runA]]),
  );
  const { run_id: statsRunId, ...actualStats } = stats.rows[0];
  assert.equal(statsRunId, runA);
  assert.deepEqual(actualStats, expectedStats);
  const outsiderStats = await db.actor(asActor(outsider), (client) =>
    client.query(runStatsQuery, [projectA.id, [runA]]),
  );
  assert.deepEqual(outsiderStats.rows, []);
  const crossProjectStats = await db.actor(asActor(viewer), (client) =>
    client.query(runStatsQuery, [projectB.id, [runB]]),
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
    client.query(runStatsQuery, [projectA.id, [deletedRun]]),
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
    (client) => client.query(runStatsQuery, [projectA.id, [deletedRun]]),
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
    // has substantially more work than the selected run. Add 1500 tombstones to
    // exercise run_deletions anti-join / PK index selection under 062.
    for (let runIndex = 0; runIndex < 10; runIndex += 1) {
      const otherRun = await createRun(projectA.id);
      await seedVolumeRun(otherRun, 250);
    }
    await seedVolumeRun(runA, 250);
    await mainClient.query(
      'ANALYZE runs, run_cases, case_attempts, verdicts, verdict_invalidations, jobs, run_deletions',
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
    await mainClient.query('ANALYZE runs, run_deletions');

    // Dedicated 1-connection pool guarantees every measurement flushes its own
    // backend's stats cleanly via pg_stat_force_next_flush() without picking up
    // unflushed counters from earlier tests.
    const measureDb = new Database(connection, { poolMax: 1 });
    try {
      const asViewerTx = (fn) => measureDb.actor(asActor(viewer), fn);
      const asOutsiderTx = (fn) => measureDb.actor(asActor(outsider), fn);
      const asWorkerTx = (fn) =>
        measureDb.worker(
          { projectId: projectA.id, workerId: 'p35-measure-worker' },
          fn,
        );

      const legacy = await measureQuery(asViewerTx, oldViewQuery, [
        projectA.id,
        runA,
      ]);
      const inline061 = await measureQuery(asViewerTx, lateralQuery, [
        projectA.id,
        runA,
      ]);
      const scopedVerdicts = await measureQuery(
        asViewerTx,
        scopedVerdictsQuery,
        [projectA.id, runA],
      );
      const scopedVerdictsWorker = await measureQuery(
        asWorkerTx,
        scopedVerdictsQuery,
        [projectA.id, runA],
      );
      const scopedRecords = await measureQuery(asViewerTx, scopedRecordsQuery, [
        projectA.id,
        runA,
      ]);
      const scopedRecordsWorker = await measureQuery(
        asWorkerTx,
        scopedRecordsQuery,
        [projectA.id, runA],
      );
      const runStatsMember = await measureQuery(asViewerTx, runStatsQuery, [
        projectA.id,
        [runA],
      ]);
      const runStatsWorker = await measureQuery(asWorkerTx, runStatsQuery, [
        projectA.id,
        [runA],
      ]);
      const runStatsOutsider = await measureQuery(asOutsiderTx, runStatsQuery, [
        projectA.id,
        [runA],
      ]);

      // Result equivalence across all 3 paths.
      assert.deepEqual(inline061.rows, legacy.rows);
      assert.equal(
        scopedVerdicts.rows.length,
        legacy.rows.filter((row) => row.verdict_id !== null).length,
      );
      assert.equal(scopedRecords.rows.length, legacy.rows.length);
      assert.equal(
        scopedVerdictsWorker.rows.length,
        scopedVerdicts.rows.length,
      );
      assert.equal(scopedRecordsWorker.rows.length, scopedRecords.rows.length);
      assert.deepEqual(runStatsOutsider.rows, []);

      // 061 inline LATERAL under 062 Layer A: core large tables use 061 indexes
      // with zero Seq Scan (run_deletions may legitimately use a single hashed
      // SubPlan scan for 255 cases vs 1500 tombstones).
      assert.doesNotMatch(
        inline061.explain,
        /Seq Scan on (?:public\.)?(?:run_cases|verdicts|case_attempts|jobs)\b/i,
        'inline LATERAL must not sequentially scan run_cases/verdicts/case_attempts/jobs',
      );
      assert.match(
        inline061.explain,
        /case_attempts_project_case_latest|case_attempts_case_no/,
      );
      assert.match(
        inline061.explain,
        /verdicts_project_case_valid|verdicts_attempt_id_key/,
      );

      // 062 Layer B SECURITY DEFINER scoped functions: zero Seq Scan on every
      // large table AND run_deletions, hitting 061 scoped indexes, with 1 probe
      // for member (<= 2) and 0 probes for worker/outsider.
      for (const [label, sample] of [
        ['run_final_valid_verdicts', scopedVerdicts],
        ['run_case_records', scopedRecords],
      ]) {
        assert.doesNotMatch(
          sample.explain,
          /Seq Scan/i,
          `${label} EXPLAIN must not contain Seq Scan`,
        );
        for (const tbl of STAT_TABLES) {
          assert.equal(
            tableSeqDelta(sample.beforeStats, sample.afterStats, tbl),
            0,
            `${label} must have 0 seq_scan on ${tbl}`,
          );
        }
        const attemptIdxHits =
          indexScanDelta(
            sample.beforeStats,
            sample.afterStats,
            'case_attempts_project_case_latest',
          ) +
          indexScanDelta(
            sample.beforeStats,
            sample.afterStats,
            'case_attempts_case_no',
          );
        const verdictIdxHits =
          indexScanDelta(
            sample.beforeStats,
            sample.afterStats,
            'verdicts_project_case_valid',
          ) +
          indexScanDelta(
            sample.beforeStats,
            sample.afterStats,
            'verdicts_attempt_id_key',
          );
        assert.ok(
          attemptIdxHits > 0,
          `${label} must hit 061 case_attempts scoped index (hits=${attemptIdxHits})`,
        );
        assert.ok(
          verdictIdxHits > 0,
          `${label} must hit 061 verdicts scoped index (hits=${verdictIdxHits})`,
        );
        assert.ok(
          sample.probes >= 1 && sample.probes <= 2,
          `${label} member run_deletions probes should be 1 (<=2), got ${sample.probes}`,
        );
      }
      assert.equal(
        scopedVerdictsWorker.probes,
        0,
        `worker run_final_valid_verdicts must have 0 run_deletions probes, got ${scopedVerdictsWorker.probes}`,
      );
      assert.equal(
        scopedRecordsWorker.probes,
        0,
        `worker run_case_records must have 0 run_deletions probes, got ${scopedRecordsWorker.probes}`,
      );
      assert.ok(
        runStatsMember.probes >= 1 && runStatsMember.probes <= 2,
        `member run_stats probes should be 1 (<=2), got ${runStatsMember.probes}`,
      );
      assert.equal(
        runStatsWorker.probes,
        0,
        `worker run_stats must have 0 run_deletions probes, got ${runStatsWorker.probes}`,
      );
      assert.equal(
        runStatsOutsider.probes,
        0,
        `outsider run_stats must have 0 run_deletions probes, got ${runStatsOutsider.probes}`,
      );

      // Performance & buffer dominance over legacy compatibility view.
      assert.ok(
        legacy.probes > scopedVerdicts.probes,
        `expected scoped verdicts probes (${scopedVerdicts.probes}) < legacy (${legacy.probes})`,
      );
      assert.ok(
        legacy.probes > scopedRecords.probes,
        `expected scoped records probes (${scopedRecords.probes}) < legacy (${legacy.probes})`,
      );
      assert.ok(
        legacy.metrics.sharedTotal > scopedVerdicts.metrics.sharedTotal * 2,
        `expected legacy shared buffers (${legacy.metrics.sharedTotal}) > 2x scoped verdicts (${scopedVerdicts.metrics.sharedTotal})`,
      );
      assert.ok(
        legacy.metrics.sharedTotal > scopedRecords.metrics.sharedTotal * 2,
        `expected legacy shared buffers (${legacy.metrics.sharedTotal}) > 2x scoped records (${scopedRecords.metrics.sharedTotal})`,
      );
      assert.ok(
        legacy.metrics.sharedTotal > inline061.metrics.sharedTotal * 2,
        `expected legacy shared buffers (${legacy.metrics.sharedTotal}) > 2x inline LATERAL (${inline061.metrics.sharedTotal})`,
      );
      assert.ok(
        legacy.metrics.executionMs > scopedVerdicts.metrics.executionMs,
        `expected scoped verdicts (${scopedVerdicts.metrics.executionMs}ms) faster than legacy (${legacy.metrics.executionMs}ms)`,
      );
      assert.ok(
        legacy.metrics.executionMs > scopedRecords.metrics.executionMs,
        `expected scoped records (${scopedRecords.metrics.executionMs}ms) faster than legacy (${legacy.metrics.executionMs}ms)`,
      );
      assert.ok(
        legacy.metrics.executionMs > inline061.metrics.executionMs,
        `expected inline LATERAL (${inline061.metrics.executionMs}ms) faster than legacy (${legacy.metrics.executionMs}ms)`,
      );

      const summaryMetrics = {
        legacy: {
          probes: legacy.probes,
          executionMs: legacy.metrics.executionMs,
          sharedHit: legacy.metrics.sharedHit,
          sharedRead: legacy.metrics.sharedRead,
        },
        inline061_on_062: {
          probes: inline061.probes,
          executionMs: inline061.metrics.executionMs,
          sharedHit: inline061.metrics.sharedHit,
          sharedRead: inline061.metrics.sharedRead,
        },
        scoped062_verdicts: {
          memberProbes: scopedVerdicts.probes,
          workerProbes: scopedVerdictsWorker.probes,
          executionMs: scopedVerdicts.metrics.executionMs,
          sharedHit: scopedVerdicts.metrics.sharedHit,
          sharedRead: scopedVerdicts.metrics.sharedRead,
        },
        scoped062_records: {
          memberProbes: scopedRecords.probes,
          workerProbes: scopedRecordsWorker.probes,
          executionMs: scopedRecords.metrics.executionMs,
          sharedHit: scopedRecords.metrics.sharedHit,
          sharedRead: scopedRecords.metrics.sharedRead,
        },
        run_stats: {
          memberProbes: runStatsMember.probes,
          workerProbes: runStatsWorker.probes,
          outsiderProbes: runStatsOutsider.probes,
          executionMs: runStatsMember.metrics.executionMs,
          sharedHit: runStatsMember.metrics.sharedHit,
          sharedRead: runStatsMember.metrics.sharedRead,
        },
      };
      console.log(
        `P35 comparison metrics: ${JSON.stringify(summaryMetrics)}\n` +
          `EXPLAIN legacy:\n${legacy.explain}\n` +
          `EXPLAIN inline061_on_062:\n${inline061.explain}\n` +
          `EXPLAIN scoped062_verdicts:\n${scopedVerdicts.explain}\n` +
          `EXPLAIN scoped062_records:\n${scopedRecords.explain}`,
      );
    } finally {
      await measureDb.close();
    }
  },
);

test('062 RLS and scoped functions enforce deletion, soft-deleted project, anti-leak, private auth, NULL run_id, and worker boundaries', async () => {
  const projectSec = await projects.create(admin, {
    name: 'P35 Security Matrix Project',
  });
  await projects.replaceMembers(admin, projectSec.id, {
    expectedVersion: projectSec.version,
    members: [
      { userId: admin.userId, role: 'owner' },
      { userId: owner.userId, role: 'owner' },
      { userId: operator.userId, role: 'operator' },
      { userId: viewer.userId, role: 'viewer' },
    ],
  });

  const secScheduleId = randomUUID();
  await root.query(
    `INSERT INTO schedules(id,project_id,name,cron,template_kind,run_template)
     VALUES($1,$2,'P35 security schedule','0 0 * * *','smoke','{}'::jsonb)`,
    [secScheduleId, projectSec.id],
  );
  const secAuthProfileId = await createAuthProfileFixture(projectSec.id);

  const liveRun = await createRun(projectSec.id, 'running');
  const liveFix = await seedFullRunFixtures(
    projectSec.id,
    liveRun,
    secScheduleId,
    secAuthProfileId,
    { localKey: '2026-12-10T01:00', scheduledAt: '2026-12-10T01:00:00Z' },
  );

  const delRun = await createRun(projectSec.id, 'running');
  await seedFullRunFixtures(
    projectSec.id,
    delRun,
    secScheduleId,
    secAuthProfileId,
    { localKey: '2026-12-10T02:00', scheduledAt: '2026-12-10T02:00:00Z' },
  );
  await root.query(
    "UPDATE runs SET status='completed',completion='complete',termination_reason='normal',version=version+1 WHERE id=$1",
    [delRun],
  );

  // Schedule occurrence with NULL run_id must remain visible to project members.
  const nullRunOccId = randomUUID();
  await root.query(
    `INSERT INTO schedule_occurrences(
       id,project_id,schedule_id,scheduled_at,scheduled_local,run_id,status
     ) VALUES($1,$2,$3,'2026-12-10T03:00:00Z','2026-12-10T03:00',NULL,'skipped')`,
    [nullRunOccId, projectSec.id, secScheduleId],
  );

  // Verify can_delete_run anti-leak for non-owners before tombstone, then
  // delete delRun through localqa_app owner (exercising deletion_write RLS
  // without recursion) and verify active/duplicate deletions stay blocked.
  for (const [roleName, actor] of [
    ['viewer', viewer],
    ['operator', operator],
    ['outsider', outsider],
  ]) {
    const canDel = await db.actor(asActor(actor), (client) =>
      client.query('SELECT public.can_delete_run($1, $2) AS allowed', [
        projectSec.id,
        delRun,
      ]),
    );
    assert.equal(
      canDel.rows[0].allowed,
      false,
      `${roleName} must not see terminal run eligibility via can_delete_run()`,
    );
  }
  await assert.rejects(
    () =>
      db.actor(asActor(owner), (client) =>
        client.query(
          'INSERT INTO run_deletions(project_id,run_id,deleted_by) VALUES($1,$2,$3)',
          [projectSec.id, liveRun, owner.userId],
        ),
      ),
    (error) => error instanceof StorageError && error.code === 'NOT_FOUND',
  );
  await db.actor(asActor(owner), (client) =>
    client.query(
      'INSERT INTO run_deletions(project_id,run_id,deleted_by) VALUES($1,$2,$3)',
      [projectSec.id, delRun, owner.userId],
    ),
  );
  await assert.rejects(
    () =>
      db.actor(asActor(owner), (client) =>
        client.query(
          'INSERT INTO run_deletions(project_id,run_id,deleted_by) VALUES($1,$2,$3)',
          [projectSec.id, delRun, owner.userId],
        ),
      ),
    (error) => error instanceof StorageError && error.code === 'NOT_FOUND',
  );

  // 1. Deleted run returns 0 rows for viewer, operator, owner, and admin across
  //    scoped functions and all run-scoped tables.
  const deletedChecks = [
    ['run_final_valid_verdicts', scopedVerdictsQuery, [projectSec.id, delRun]],
    ['run_case_records', scopedRecordsQuery, [projectSec.id, delRun]],
    ['run_stats', runStatsQuery, [projectSec.id, [delRun]]],
    [
      'runs',
      'SELECT id FROM runs WHERE project_id=$1 AND id=$2',
      [projectSec.id, delRun],
    ],
    [
      'run_cases',
      'SELECT id FROM run_cases WHERE project_id=$1 AND run_id=$2',
      [projectSec.id, delRun],
    ],
    [
      'case_attempts',
      'SELECT id FROM case_attempts WHERE project_id=$1 AND run_id=$2',
      [projectSec.id, delRun],
    ],
    [
      'jobs',
      'SELECT id FROM jobs WHERE project_id=$1 AND run_id=$2',
      [projectSec.id, delRun],
    ],
    [
      'action_intents',
      'SELECT id FROM action_intents WHERE project_id=$1 AND run_id=$2',
      [projectSec.id, delRun],
    ],
    [
      'schedule_occurrences',
      'SELECT id FROM schedule_occurrences WHERE project_id=$1 AND run_id=$2',
      [projectSec.id, delRun],
    ],
    [
      'model_requests',
      'SELECT request_id FROM model_requests WHERE project_id=$1 AND run_id=$2',
      [projectSec.id, delRun],
    ],
    [
      'input_requests',
      'SELECT id FROM input_requests WHERE project_id=$1 AND run_id=$2',
      [projectSec.id, delRun],
    ],
    [
      'notification_deliveries',
      'SELECT ref FROM notification_deliveries WHERE project_id=$1 AND run_id=$2',
      [projectSec.id, delRun],
    ],
  ];
  for (const [roleName, actor] of [
    ['viewer', viewer],
    ['operator', operator],
    ['owner', owner],
    ['admin', admin],
  ]) {
    for (const [target, sql, params] of deletedChecks) {
      const res = await db.actor(asActor(actor), (client) =>
        client.query(sql, params),
      );
      assert.deepEqual(
        res.rows,
        [],
        `deleted run must return 0 rows on ${target} for ${roleName}`,
      );
    }
  }
  // Non-admin roles also see 0 rows on run_sessions for deleted runs (026 admin_write remains untouched).
  for (const [roleName, actor] of [
    ['viewer', viewer],
    ['operator', operator],
    ['owner', owner],
  ]) {
    const res = await db.actor(asActor(actor), (client) =>
      client.query(
        'SELECT run_id FROM run_sessions WHERE project_id=$1 AND run_id=$2',
        [projectSec.id, delRun],
      ),
    );
    assert.deepEqual(
      res.rows,
      [],
      `deleted run_sessions must return 0 rows for ${roleName}`,
    );
  }

  // Notification deliveries operator insert/update policies keep 'operator' level and run visibility.
  await assert.rejects(
    () =>
      db.actor(asActor(viewer), (client) =>
        client.query(
          `INSERT INTO notification_deliveries(project_id,run_id,event,ref,status)
           VALUES($1,$2,'input.requested','viewer-denied','sending')`,
          [projectSec.id, liveRun],
        ),
      ),
    (error) => error instanceof StorageError && error.code === 'NOT_FOUND',
  );
  await assert.rejects(
    () =>
      db.actor(asActor(operator), (client) =>
        client.query(
          `INSERT INTO notification_deliveries(project_id,run_id,event,ref,status)
           VALUES($1,$2,'input.requested','deleted-run-denied','sending')`,
          [projectSec.id, delRun],
        ),
      ),
    (error) => error instanceof StorageError && error.code === 'NOT_FOUND',
  );
  await db.actor(asActor(operator), async (client) => {
    await client.query(
      `INSERT INTO notification_deliveries(project_id,run_id,event,ref,status)
       VALUES($1,$2,'input.requested','operator-ok','sending')`,
      [projectSec.id, liveRun],
    );
    const updated = await client.query(
      `UPDATE notification_deliveries SET status='sent'
        WHERE project_id=$1 AND run_id=$2 AND ref='operator-ok'`,
      [projectSec.id, liveRun],
    );
    assert.equal(updated.rowCount, 1);
  });

  // 2. action_intents private auth rows: admin sees private row on live run only;
  //    viewer/operator/owner never see private auth rows; deleted run hides from admin too.
  const adminLiveIntents = await db.actor(asActor(admin), (client) =>
    client.query(
      'SELECT id FROM action_intents WHERE project_id=$1 AND run_id=$2 ORDER BY id',
      [projectSec.id, liveRun],
    ),
  );
  assert.deepEqual(
    adminLiveIntents.rows.map((r) => r.id),
    [liveFix.publicIntentId, liveFix.privateIntentId].sort(),
  );
  for (const [roleName, actor] of [
    ['viewer', viewer],
    ['operator', operator],
    ['owner', owner],
  ]) {
    const memberLiveIntents = await db.actor(asActor(actor), (client) =>
      client.query(
        'SELECT id FROM action_intents WHERE project_id=$1 AND run_id=$2 ORDER BY id',
        [projectSec.id, liveRun],
      ),
    );
    assert.deepEqual(
      memberLiveIntents.rows.map((r) => r.id),
      [liveFix.publicIntentId],
      `${roleName} must see only public action_intents on live run`,
    );
  }

  // 3. schedule_occurrences with run_id IS NULL stays visible to all project members & admin;
  //    run_visible(pid, NULL) keeps non-STRICT semantics.
  for (const [roleName, actor] of [
    ['viewer', viewer],
    ['operator', operator],
    ['owner', owner],
    ['admin', admin],
  ]) {
    const occs = await db.actor(asActor(actor), (client) =>
      client.query(
        'SELECT id FROM schedule_occurrences WHERE project_id=$1 ORDER BY id',
        [projectSec.id],
      ),
    );
    assert.deepEqual(
      occs.rows.map((r) => r.id),
      [liveFix.occurrenceId, nullRunOccId].sort(),
      `${roleName} must see live and NULL-run schedule_occurrences only`,
    );
  }
  const viewerNullRunVisible = await db.actor(asActor(viewer), (client) =>
    client.query('SELECT public.run_visible($1, NULL) AS visible', [
      projectSec.id,
    ]),
  );
  assert.equal(viewerNullRunVisible.rows[0].visible, true);
  const outsiderNullRunVisible = await db.actor(asActor(outsider), (client) =>
    client.query('SELECT public.run_visible($1, NULL) AS visible', [
      projectSec.id,
    ]),
  );
  assert.equal(outsiderNullRunVisible.rows[0].visible, false);

  // 4. Soft-deleted project returns 0 rows for BOTH admin and viewer, and
  //    deleted_project_ids() leaks zero UUIDs to any non-admin localqa_app role.
  const projectSoftDel = await projects.create(admin, {
    name: 'P35 Soft Deleted Project',
  });
  await projects.replaceMembers(admin, projectSoftDel.id, {
    expectedVersion: projectSoftDel.version,
    members: [
      { userId: admin.userId, role: 'owner' },
      { userId: viewer.userId, role: 'viewer' },
    ],
  });
  const softScheduleId = randomUUID();
  await root.query(
    `INSERT INTO schedules(id,project_id,name,cron,template_kind,run_template)
     VALUES($1,$2,'P35 soft-del schedule','0 0 * * *','smoke','{}'::jsonb)`,
    [softScheduleId, projectSoftDel.id],
  );
  const softAuthProfileId = await createAuthProfileFixture(projectSoftDel.id);
  const softDelRun = await createRun(projectSoftDel.id, 'running');
  await seedFullRunFixtures(
    projectSoftDel.id,
    softDelRun,
    softScheduleId,
    softAuthProfileId,
    { localKey: '2026-12-10T04:00', scheduledAt: '2026-12-10T04:00:00Z' },
  );
  await root.query(
    "UPDATE runs SET status='completed',completion='complete',termination_reason='normal',version=version+1 WHERE id=$1",
    [softDelRun],
  );
  await root.query(
    'UPDATE projects SET deleted_at = clock_timestamp(), version = version + 1 WHERE id = $1',
    [projectSoftDel.id],
  );

  const softDelChecks = [
    [
      'run_final_valid_verdicts',
      scopedVerdictsQuery,
      [projectSoftDel.id, softDelRun],
    ],
    ['run_case_records', scopedRecordsQuery, [projectSoftDel.id, softDelRun]],
    ['run_stats', runStatsQuery, [projectSoftDel.id, [softDelRun]]],
    ['runs', 'SELECT id FROM runs WHERE project_id=$1', [projectSoftDel.id]],
    [
      'run_cases',
      'SELECT id FROM run_cases WHERE project_id=$1',
      [projectSoftDel.id],
    ],
    [
      'case_attempts',
      'SELECT id FROM case_attempts WHERE project_id=$1',
      [projectSoftDel.id],
    ],
    ['jobs', 'SELECT id FROM jobs WHERE project_id=$1', [projectSoftDel.id]],
    [
      'verdicts',
      'SELECT id FROM verdicts WHERE project_id=$1',
      [projectSoftDel.id],
    ],
    [
      'action_intents',
      'SELECT id FROM action_intents WHERE project_id=$1',
      [projectSoftDel.id],
    ],
    [
      'schedule_occurrences',
      'SELECT id FROM schedule_occurrences WHERE project_id=$1',
      [projectSoftDel.id],
    ],
    [
      'model_requests',
      'SELECT request_id FROM model_requests WHERE project_id=$1',
      [projectSoftDel.id],
    ],
    [
      'input_requests',
      'SELECT id FROM input_requests WHERE project_id=$1',
      [projectSoftDel.id],
    ],
  ];
  for (const [roleName, actor] of [
    ['admin', admin],
    ['viewer', viewer],
  ]) {
    for (const [target, sql, params] of softDelChecks) {
      const res = await db.actor(asActor(actor), (client) =>
        client.query(sql, params),
      );
      assert.deepEqual(
        res.rows,
        [],
        `soft-deleted project must return 0 rows on ${target} for ${roleName}`,
      );
    }
  }

  for (const [roleName, actor] of [
    ['viewer', viewer],
    ['operator', operator],
    ['owner', owner],
    ['outsider', outsider],
  ]) {
    const res = await db.actor(asActor(actor), (client) =>
      client.query('SELECT public.deleted_project_ids() AS ids'),
    );
    assert.deepEqual(
      res.rows[0].ids,
      [],
      `non-admin (${roleName}) calling deleted_project_ids() must receive empty array`,
    );
  }
  const adminDeletedIds = await db.actor(asActor(admin), (client) =>
    client.query('SELECT public.deleted_project_ids() AS ids'),
  );
  assert.ok(
    Array.isArray(adminDeletedIds.rows[0].ids) &&
      adminDeletedIds.rows[0].ids.includes(projectSoftDel.id),
    'admin calling deleted_project_ids() should include soft-deleted project id',
  );

  // 5. localqa_worker: cross-project returns 0 rows; same-project preserves
  //    028/061 visibility (including deleted runs, excluding private auth intents)
  //    with 0 run_deletions probes.
  const workerMeasureDb = new Database(connection, { poolMax: 1 });
  try {
    const crossWorkerTx = (fn) =>
      workerMeasureDb.worker(
        { projectId: projectB.id, workerId: 'p35-sec-cross-worker' },
        fn,
      );
    const sameWorkerTx = (fn) =>
      workerMeasureDb.worker(
        { projectId: projectSec.id, workerId: 'p35-sec-same-worker' },
        fn,
      );

    for (const [label, sql, params] of [
      [
        'run_final_valid_verdicts',
        scopedVerdictsQuery,
        [projectSec.id, liveRun],
      ],
      ['run_case_records', scopedRecordsQuery, [projectSec.id, liveRun]],
      ['run_stats', runStatsQuery, [projectSec.id, [liveRun]]],
      [
        'runs',
        'SELECT id FROM runs WHERE project_id=$1 AND id=$2',
        [projectSec.id, liveRun],
      ],
      [
        'run_cases',
        'SELECT id FROM run_cases WHERE project_id=$1 AND run_id=$2',
        [projectSec.id, liveRun],
      ],
      [
        'action_intents',
        'SELECT id FROM action_intents WHERE project_id=$1 AND run_id=$2',
        [projectSec.id, liveRun],
      ],
    ]) {
      const res = await measureQuery(crossWorkerTx, sql, params, [
        'run_deletions',
      ]);
      assert.deepEqual(
        res.rows,
        [],
        `cross-project worker must see 0 rows on ${label}`,
      );
      assert.equal(
        res.probes,
        0,
        `cross-project worker on ${label} must have 0 run_deletions probes`,
      );
    }

    for (const targetRun of [liveRun, delRun]) {
      const wVerdicts = await measureQuery(
        sameWorkerTx,
        scopedVerdictsQuery,
        [projectSec.id, targetRun],
        ['run_deletions'],
      );
      assert.equal(wVerdicts.rows.length, 1);
      assert.equal(wVerdicts.probes, 0);

      const wRecords = await measureQuery(
        sameWorkerTx,
        scopedRecordsQuery,
        [projectSec.id, targetRun],
        ['run_deletions'],
      );
      assert.equal(wRecords.rows.length, 1);
      assert.equal(wRecords.probes, 0);

      const wStats = await measureQuery(
        sameWorkerTx,
        runStatsQuery,
        [projectSec.id, [targetRun]],
        ['run_deletions'],
      );
      assert.equal(wStats.rows.length, 1);
      assert.equal(wStats.probes, 0);
    }

    // Worker still cannot see private auth action_intents (012 worker_scope untouched).
    const workerIntents = await db.worker(
      { projectId: projectSec.id, workerId: 'p35-sec-same-worker' },
      (client) =>
        client.query(
          'SELECT id FROM action_intents WHERE project_id=$1 AND run_id=$2',
          [projectSec.id, liveRun],
        ),
    );
    assert.deepEqual(
      workerIntents.rows.map((r) => r.id),
      [liveFix.publicIntentId],
    );
  } finally {
    await workerMeasureDb.close();
  }
});

test('062 P31 missing indexes exist and are chosen by the PostgreSQL 18 planner', async () => {
  const expectedIndexes = [
    ['auth_success_gates', 'auth_success_gates_session'],
    ['model_requests', 'model_requests_project_run_request'],
    ['model_requests', 'model_requests_project_reservation'],
    ['input_requests', 'input_requests_run_pending'],
    ['input_requests', 'input_requests_project_pending'],
    ['budget_reservations', 'budget_reservations_reserved_task'],
    ['reproductions', 'reproductions_project_run'],
  ];
  const idxRows = (
    await mainClient.query(
      `SELECT tablename, indexname
         FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname = ANY($1::text[])`,
      [expectedIndexes.map(([, name]) => name)],
    )
  ).rows;
  const found = new Map(idxRows.map((row) => [row.indexname, row.tablename]));
  for (const [table, index] of expectedIndexes) {
    assert.equal(
      found.get(index),
      table,
      `expected index ${index} on public.${table}`,
    );
  }

  // Seed resolved vs pending input_requests rows so partial index selectivity
  // beats input_requests_project_run deterministically.
  await root.query(
    `INSERT INTO input_requests(id,project_id,run_id,version,document)
     SELECT gen_random_uuid(),$1,$2,1,
            CASE WHEN g <= 2
              THEN '{"status":"pending","prompt":"p35 pending"}'::jsonb
              ELSE '{"status":"resolved","prompt":"p35 resolved"}'::jsonb
            END
       FROM generate_series(1,52) g`,
    [projectA.id, runA],
  );
  await mainClient.query(
    'ANALYZE auth_success_gates, model_requests, input_requests, budget_reservations, reproductions',
  );

  const probeId = randomUUID();
  const explainChecks = [
    [
      'auth_success_gates_session',
      'SELECT id FROM public.auth_success_gates WHERE auth_session_id = $1',
      [probeId],
    ],
    [
      'model_requests_project_run_request',
      'SELECT request_id FROM public.model_requests WHERE project_id = $1 AND run_id = $2 ORDER BY request_id',
      [projectA.id, runA],
    ],
    [
      'model_requests_project_reservation',
      'SELECT request_id FROM public.model_requests WHERE project_id = $1 AND reservation_id = $2',
      [projectA.id, probeId],
    ],
    [
      'input_requests_run_pending',
      "SELECT id FROM public.input_requests WHERE run_id = $1 AND document->>'status' = 'pending' ORDER BY id",
      [runA],
    ],
    [
      'input_requests_project_pending',
      "SELECT 1 FROM public.input_requests WHERE project_id = $1 AND run_id = $2 AND document->>'status' = 'pending'",
      [projectA.id, runA],
    ],
    [
      'budget_reservations_reserved_task',
      "SELECT id FROM public.budget_reservations WHERE project_id = $1 AND task_id = $2 AND status = 'reserved'",
      [projectA.id, probeId],
    ],
    [
      'reproductions_project_run',
      'SELECT id FROM public.reproductions WHERE project_id = $1 AND run_id = $2 ORDER BY id',
      [projectA.id, runA],
    ],
  ];

  for (const [indexName, sql, params] of explainChecks) {
    const plan = await db.actor(asActor(admin), async (client) => {
      await client.query('SET LOCAL enable_seqscan = off');
      const res = await client.query('EXPLAIN (FORMAT TEXT) ' + sql, params);
      return res.rows.map((row) => row['QUERY PLAN']).join('\n');
    });
    assert.match(
      plan,
      new RegExp(`\\b${indexName}\\b`),
      `expected planner to use ${indexName} for:\n${sql}\nplan:\n${plan}`,
    );
  }
});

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
