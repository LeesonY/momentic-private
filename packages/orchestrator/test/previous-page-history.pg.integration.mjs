// Runs on the isolated PostgreSQL 18 database created by scripts/test-pg.mjs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { migrate } from '@localqa/storage';
import {
  buildKnownPageFacts,
  readPreviousPageHistory,
} from '../dist/session-agent.js';

const { Client } = createRequire(
  new URL('../../storage/package.json', import.meta.url),
)('pg');
const connection = process.env.LOCALQA_TEST_DATABASE_URL;
if (!connection || new URL(connection).pathname !== '/localqa_p54')
  throw new Error('Requires a disposable localqa_p54 database');
const samples = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/report.sample.json', import.meta.url),
    'utf8',
  ),
).cases;
const origin = 'https://history.test:8443';
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const empty = { snapshots: [], cases: [] };

test('page history respects visible terminal runs, environment, origin, TTL and explicit selection under RLS', async (t) => {
  await migrate(connection);
  const db = new Client({ connectionString: connection });
  await db.connect();
  t.after(async () => {
    try {
      await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  });
  await db.query('BEGIN');
  const projectId = randomUUID(),
    other = randomUUID(),
    actor = randomUUID(),
    env = randomUUID(),
    otherEnv = randomUUID();
  await db.query(
    `INSERT INTO users(id,email,display_name,password_hash,global_role)
    VALUES($1,'history@example.invalid','history','scrypt$'||gen_random_uuid()::text,'member')`,
    [actor],
  );
  await db.query(
    `INSERT INTO projects(id,name) VALUES($1,'history'),($2,'other')`,
    [projectId, other],
  );
  await db.query(
    `INSERT INTO project_members(project_id,user_id,role) VALUES($1,$3,'viewer'),($2,$3,'viewer')`,
    [projectId, other, actor],
  );
  for (const id of [env, otherEnv]) {
    await db.query(
      'INSERT INTO environments(id,project_id,version) VALUES($1,$2,2)',
      [id, projectId],
    );
    for (const version of [1, 2])
      await db.query(
        'INSERT INTO environment_versions(project_id,environment_id,version,document) VALUES($1,$2,$3,$4)',
        [projectId, id, version, { projectId, id, version }],
      );
  }
  async function run({
    pid = projectId,
    environment = env,
    version = environment ? 2 : null,
    url = origin + '/list',
    status = 'completed',
    minutes = 1,
    created = minutes,
  } = {}) {
    const id = randomUUID();
    await db.query(
      `INSERT INTO runs(id,project_id,creator_id,display_url,status,phase,completion,
      effective_config,budget_used,environment_id,environment_version,updated_at,created_at)
      VALUES($1,$2,$3,$4,$5,'execute','none',$6,'{}',$7,$8,$9,$10)`,
      [
        id,
        pid,
        actor,
        url,
        status,
        { environmentVersion: version },
        environment,
        version,
        ago(minutes),
        ago(created),
      ],
    );
    return id;
  }
  async function seed(runId, age = 2, status = 'blocked') {
    const id = randomUUID(),
      task = randomUUID(),
      attemptId = randomUUID(),
      verdictId = randomUUID();
    const sample = samples.find((c) => c.outcome === status);
    const definition = {
      ...sample.definition,
      title: `检查 ${status}`,
      id,
      runId,
      projectId,
      outline: [`Navigate ${origin}/list`],
    };
    const verdict = {
      ...sample.verdict,
      id: verdictId,
      caseId: id,
      attemptId,
      createdAt: ago(age),
    };
    await db.query(
      `INSERT INTO run_cases(id,project_id,run_id,document,criteria_hash) VALUES($1,$2,$3,$4,repeat('a',64))`,
      [id, projectId, runId, definition],
    );
    await db.query(
      `INSERT INTO jobs(id,project_id,run_id,case_id,unique_key,role,status,document,worker_id,lease_until,fencing_token)
       VALUES($1,$2,$3,$4,$5,'executor','running','{}','history',now()+interval '1 hour',1)`,
      [task, projectId, runId, id, `history:${task}`],
    );
    await db.query(
      `INSERT INTO case_attempts(id,project_id,run_id,case_id,task_id,attempt_number,status,context_id) VALUES($1,$2,$3,$4,$5,1,'completed',gen_random_uuid())`,
      [attemptId, projectId, runId, id, task],
    );
    if (status === 'passed') {
      const artifact = randomUUID();
      await db.query(
        `INSERT INTO artifacts(id,project_id,run_id,task_id,document,retain_until)
         VALUES($1,$2,$3,$4,$5,now()+interval '1 day')`,
        [
          artifact,
          projectId,
          runId,
          task,
          {
            id: artifact,
            projectId,
            runId,
            taskId: task,
            status: 'available',
            redaction: 'applied',
          },
        ],
      );
      verdict.criterionResults = verdict.criterionResults.map((result) => ({
        ...result,
        evidenceRefs: [artifact],
      }));
    }
    await db.query(
      `INSERT INTO verdicts(id,project_id,case_id,attempt_id,document,payload_hash,fencing_token) VALUES($1,$2,$3,$4,$5,repeat('b',64),1)`,
      [verdictId, projectId, id, attemptId, verdict],
    );
    if (status !== 'blocked') return;
    const snapshot = {
      snapshotId: randomUUID(),
      displayUrl: origin + '/list',
      title: '列表',
      redacted: true,
      capturedAt: ago(age),
      nodes: [{ visible: true, text: '共 1 条' }],
      stateVersion: 1,
      truncated: false,
    };
    await db.query(
      `INSERT INTO page_snapshots(id,project_id,run_id,task_id,document) VALUES($1,$2,$3,$4,$5)`,
      [snapshot.snapshotId, projectId, runId, task, snapshot],
    );
    return { snapshot, task };
  }
  async function finish(id, status, minutes) {
    await db.query(
      'UPDATE runs SET status=$2, updated_at=$3, version=version+1 WHERE id=$1',
      [id, status, ago(minutes)],
    );
  }
  const current = await run({ status: 'running', url: origin + '/start' });
  const earlier = await run({ status: 'running', created: 50 });
  await seed(earlier, 45);
  await finish(earlier, 'completed', 40);
  const latest = await run({ status: 'running', created: 500 });
  const { snapshot, task } = await seed(latest, 25);
  await seed(latest, 400);
  await seed(latest, 23, 'issue_found');
  await seed(latest, 24, 'passed');
  await seed(latest, 401, 'passed');
  const deleted = await run();
  await db.query(
    'INSERT INTO run_deletions(project_id,run_id,deleted_by) VALUES($1,$2,$3)',
    [projectId, deleted, actor],
  );
  const active = await run({ status: 'running' });
  await run({ environment: otherEnv });
  await run({ version: 1 });
  await run({ url: 'http://history.test:8443/list' });
  await run({ url: 'https://history.test/list' });
  await run({ url: 'https://other.test:8443/list' });
  const noEnv = await run({ environment: null, status: 'running' });
  const expired = await run({
    environment: null,
    status: 'running',
    created: 365,
  });
  await seed(expired, 362);
  await finish(expired, 'completed', 361);
  const foreign = await run({ pid: other, environment: null });
  const profile = randomUUID(),
    auth = randomUUID();
  await db.query('INSERT INTO auth_profiles(id,project_id) VALUES($1,$2)', [
    profile,
    projectId,
  ]);
  await db.query(
    'INSERT INTO auth_profile_versions(project_id,auth_profile_id,version,document) VALUES($1,$2,1,$3)',
    [projectId, profile, { id: profile, projectId, version: 1 }],
  );
  await db.query(
    `INSERT INTO run_auth_scopes(project_id,run_id,auth_profile_id,auth_profile_version,context_version,status) VALUES($1,$2,$3,1,1,'granted')`,
    [projectId, latest, profile],
  );
  await db.query(
    `INSERT INTO auth_execution_sessions(id,project_id,run_id,task_id,worker_id,fencing_token,context_version,context_id,auth_profile_id,auth_profile_version,auth_epoch,purpose,status,expires_at)
    VALUES($1,$2,$3,$4,'history',1,1,gen_random_uuid(),$5,1,1,'initializer','ended',now())`,
    [auth, projectId, latest, task, profile],
  );
  await db.query(
    `INSERT INTO page_snapshots(id,project_id,run_id,task_id,document,auth_session_id)
    VALUES(gen_random_uuid(),$1,$2,$3,$4,$5),(gen_random_uuid(),$1,$2,$3,$6,NULL)`,
    [projectId, latest, task, snapshot, auth, { ...snapshot, redacted: false }],
  );
  await db.query(
    `INSERT INTO runs(id,project_id,creator_id,display_url,status,phase,completion,effective_config,budget_used,updated_at,created_at)
      SELECT gen_random_uuid(),$1,$2,'https://history.test/','completed','execute','none','{}','{}',now()-interval '2 days',now()-interval '2 days' FROM generate_series(1,1500)`,
    [projectId, actor],
  );
  await finish(latest, 'failed', 20);
  await db.query('ANALYZE runs');
  let lookup;
  const historyReads = [];
  const client = {
    query(sql, params) {
      if (sql.includes('JOIN runs cur')) lookup = { sql, params };
      if (
        sql.includes('FROM page_snapshots') ||
        sql.includes('run_case_records')
      )
        historyReads.push(params[1]);
      return db.query(sql, params);
    },
  };
  async function asViewer(user = actor) {
    await db.query('SET LOCAL ROLE localqa_app');
    await db.query("SELECT set_config('localqa.actor_id',$1,true)", [user]);
  }
  const read = (id, previousRunId) =>
    readPreviousPageHistory(client, {
      projectId,
      id,
      effectiveConfig: { previousRunId },
    });
  await asViewer();
  const history = await read(current);
  assert.deepEqual(history.snapshots, [snapshot]);
  assert.deepEqual(
    history.cases.map((c) => c.definition.runId),
    [latest, latest, latest],
  );
  assert.deepEqual(
    history.cases.map((c) => c.outcome),
    ['issue_found', 'passed', 'blocked'],
  );
  const [fact] = buildKnownPageFacts(
    history.snapshots,
    history.cases,
    [origin],
    origin,
  );
  assert.equal(fact.listTotal, 1);
  assert.equal(
    fact.lastBlocked.reasonCode,
    samples.find((c) => c.outcome === 'blocked').verdict.reasonCode,
  );
  assert.deepEqual(fact.recentCoverage, { tested: 3, passed: ['检查 passed'] });
  const plan = (
    await db.query(
      'EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ' + lookup.sql,
      lookup.params,
    )
  ).rows
    .map((r) => r['QUERY PLAN'])
    .join('\n');
  assert.match(
    plan,
    /Index Scan using runs_project_finished on runs r\b/,
    plan,
  );
  assert.doesNotMatch(plan, /Seq Scan on runs\b/, plan);
  t.diagnostic(
    plan
      .split('\n')
      .filter((line) => line.includes('on runs '))
      .join('\n'),
  );
  assert.deepEqual(await read(noEnv), empty);
  assert.deepEqual(
    historyReads,
    [latest, latest],
    'expired and foreign runs must not even be queried for evidence',
  );
  historyReads.length = 0;
  assert.equal(
    (await read(current, earlier)).cases[0].definition.runId,
    earlier,
  );
  assert.equal(
    (await read(current, expired)).cases[0].definition.runId,
    expired,
  );
  for (const invalid of [active, deleted, foreign, current, randomUUID()])
    assert.deepEqual(await read(current, invalid), empty);
  await asViewer(randomUUID());
  assert.deepEqual(await read(current), empty);
  assert.deepEqual(await read(current, latest), empty);
  assert.deepEqual(
    historyReads,
    [earlier, earlier, expired, expired],
    'no fallback from invalid or inaccessible explicit IDs',
  );
  await db.query('RESET ROLE');
  const cancelled = await run({
    environment: null,
    status: 'running',
    created: 10,
  });
  await seed(cancelled, 9);
  for (let i = 0; i < 101; i++) await seed(cancelled, 6, 'passed');
  await finish(cancelled, 'cancelled', 5);
  await asViewer();
  const saturated = await read(noEnv);
  assert.equal(saturated.cases[0].definition.runId, cancelled);
  assert.equal(
    saturated.cases.filter((item) => item.outcome === 'passed').length,
    100,
  );
  assert.equal(saturated.cases.at(-1).outcome, 'blocked');
  assert.equal((await read(current)).cases[0].definition.runId, latest);
});
