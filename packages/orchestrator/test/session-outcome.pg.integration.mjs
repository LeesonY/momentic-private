// Review p156: the explorer objective and reached-page SQL against a
// disposable PostgreSQL 18 only (scripts/test-pg.mjs, deploy/66/test.sh
// --suite pg). Admin service role under forced RLS, as Coordinator.tx uses.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import {
  AccountsRepository,
  Database,
  ProjectRepository,
  countLedgerBusinessWrites,
  migrate,
  settleActionIntent,
} from '@localqa/storage';
import { SessionAgent, explorerReachedPage } from '../dist/index.js';

const pg = createRequire(
  new URL('../../storage/package.json', import.meta.url),
)('pg');
const connection = process.env.LOCALQA_TEST_DATABASE_URL;
const uri = connection ? new URL(connection) : null;
if (!uri || uri.pathname !== '/localqa_p156')
  throw new Error('P156_REQUIRES_DISPOSABLE_PG_ONLY');

const example = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/report.sample.json', import.meta.url),
    'utf8',
  ),
).run.effectiveConfig;
let db, root, admin, project;

async function seedRun(objective) {
  const runId = randomUUID();
  await root.query(
    `INSERT INTO runs (id, project_id, creator_id, display_url, status,
     phase, completion, context_version, version, effective_config, budget_used)
     VALUES ($1,$2,$3,'https://fixture.p156.test/','running','execute','none',2,1,$4,$5)`,
    [
      runId,
      project.id,
      admin.userId,
      { ...example, allowedOrigins: ['https://fixture.p156.test'] },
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
      { ...example.budget, maxActiveSeconds: 3600, maxModelCalls: 100 },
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
    'INSERT INTO run_sessions (project_id, run_id, document) VALUES ($1,$2,$3)',
    [
      project.id,
      runId,
      {
        objective,
        round: 1,
        status: 'planning',
        plan: '',
        caseIds: [],
        exploredUrls: [],
        coverageGaps: [],
        summary: '',
        history: [],
      },
    ],
  );
  return { id: runId, projectId: project.id, contextVersion: 2 };
}

async function message(run, contextVersion, text, at) {
  await root.query(
    'INSERT INTO run_messages (id,project_id,run_id,actor_id,context_version,redacted_text,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [
      randomUUID(),
      run.projectId,
      run.id,
      admin.userId,
      contextVersion,
      text,
      at,
    ],
  );
}

async function explorer(run, role = 'explorer') {
  const id = randomUUID();
  await root.query(
    `INSERT INTO jobs (id,project_id,run_id,case_id,unique_key,role,status,attempt,document)
     VALUES ($1,$2,$3,NULL,$4,$5,'succeeded',1,$6)`,
    [
      id,
      run.projectId,
      run.id,
      `p156:${id}`,
      role,
      {
        id,
        runId: run.id,
        role,
        caseId: null,
        status: 'succeeded',
        attempt: 1,
        summary: 'explore',
        elapsedSeconds: 0,
      },
    ],
  );
  return id;
}

async function snapshot(run, taskId, responseStatus) {
  await root.query(
    'INSERT INTO page_snapshots (id,project_id,run_id,task_id,document) VALUES ($1,$2,$3,$4,$5)',
    [
      randomUUID(),
      run.projectId,
      run.id,
      taskId,
      {
        displayUrl: 'https://fixture.p156.test/',
        redacted: true,
        responseStatus,
      },
    ],
  );
}

before(async () => {
  await migrate(connection);
  db = new Database(connection);
  root = new pg.Client({ connectionString: connection });
  await root.connect();
  const user = await new AccountsRepository(db).bootstrap({
    email: 'p156-admin@fixture.test',
    displayName: 'P156 fixture',
    password: randomBytes(24).toString('hex'),
  });
  admin = { userId: user.id };
  project = await new ProjectRepository(db).create(admin, {
    name: 'P156 session outcome fixture',
  });
});

after(async () => {
  await root?.end();
  await db?.close?.();
});

test('explorerObjective reads the objective and the latest user messages of the current context under RLS', async () => {
  const run = await seedRun('测试系统配置下的账号与日志');
  await message(run, 1, '先看账号管理', '2026-12-01T00:00:01Z');
  await message(run, 2, '再看操作日志', '2026-12-01T00:00:02Z');
  await message(run, 2, '先看账号管理', '2026-12-01T00:00:03Z');
  await message(run, 2, '最后看角色', '2026-12-01T00:00:04Z');
  await message(run, 3, '未来上下文的消息', '2026-12-01T00:00:05Z');
  const agent = new SessionAgent({});
  const objective = await db.actor(admin, (client) =>
    agent.explorerObjective(client, run),
  );
  // Newest three of context <= 2, oldest first; duplicates removed.
  assert.equal(
    objective,
    '测试系统配置下的账号与日志；再看操作日志；先看账号管理；最后看角色',
  );
  const other = await seedRun('只读冒烟');
  assert.equal(
    await db.actor(admin, (client) => agent.explorerObjective(client, other)),
    '只读冒烟',
  );
});

test('explorerReachedPage counts only explorer pages that answered below 400', async () => {
  const run = await seedRun('入口 502');
  const task = await explorer(run);
  await snapshot(run, task, 502);
  await snapshot(run, task, 404);
  const reached = (r) =>
    db.actor(admin, (client) => explorerReachedPage(client, r));
  assert.equal(await reached(run), false);
  // An executor's page does not count as exploration.
  await snapshot(run, await explorer(run, 'executor'), 200);
  assert.equal(await reached(run), false);
  await snapshot(run, task, null);
  assert.equal(await reached(run), true, 'a route change without status');
  const ok = await seedRun('入口 200');
  await snapshot(ok, await explorer(ok), 200);
  assert.equal(await reached(ok), true);
  const none = await seedRun('没有探索');
  assert.equal(await reached(none), false);
});

async function intent(run, taskId, kind) {
  const reservation = randomUUID();
  await root.query(
    `INSERT INTO budget_reservations(id,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,status)
     VALUES ($1,$2,$3,$4,$5,1,'action','{"actions":1}','reserved')`,
    [reservation, run.projectId, run.id, taskId, randomUUID()],
  );
  const id = randomUUID();
  await root.query(
    `INSERT INTO action_intents(id,project_id,run_id,task_id,fencing_token,context_version,reservation_id,tool_call,business_write_kind)
     VALUES ($1,$2,$3,$4,1,2,$5,'{"name":"click","args":{}}',$6)`,
    [id, run.projectId, run.id, taskId, reservation, kind],
  );
  return id;
}

const row = async (id) =>
  (
    await root.query(
      'SELECT outcome,business_write_kind,write_observation FROM action_intents WHERE id=$1',
      [id],
    )
  ).rows[0];

test('P5 settlement (migration 050): "no write observed" keeps the write classification and leaves the ledger count', async () => {
  const run = await seedRun('新建Agent 只看字段');
  const task = await explorer(run, 'executor');
  const opened = await intent(run, task, 'create');
  const saved = await intent(run, task, 'save');
  const ordinary = await intent(run, task, null);
  const ambiguous = await intent(run, task, 'create');
  const settle = (id, outcome, noWrite) =>
    db.actor(admin, (client) =>
      settleActionIntent(client, id, outcome, 'hash-' + id, noWrite),
    );

  await settle(opened, 'succeeded', true);
  await settle(saved, 'succeeded', false);
  assert.deepEqual(await row(opened), {
    outcome: 'succeeded',
    business_write_kind: 'create',
    write_observation: 'none_observed',
  });
  assert.deepEqual(await row(saved), {
    outcome: 'succeeded',
    business_write_kind: 'save',
    write_observation: null,
  });
  // The ledger count excludes "opened a form, no write observed": it keeps
  // the real 保存 and the still-unsettled create (a possible write).
  const ledger = () =>
    db.actor(admin, (client) => countLedgerBusinessWrites(client, run));
  assert.equal(await ledger(), 2);
  // Replay safety and P10 deferral still find a business write on the task.
  const written = await root.query(
    `SELECT 1 FROM action_intents WHERE project_id=$1 AND run_id=$2 AND task_id=$3
       AND business_write_kind IS NOT NULL AND auth_session_id IS NULL AND id=$4`,
    [run.projectId, run.id, task, opened],
  );
  assert.equal(written.rowCount, 1);
  // Only a succeeded, classified intent can carry the marker.
  await assert.rejects(
    settleActionIntent(root, ordinary, 'succeeded', 'h', true),
    { code: '23514' },
  );
  await assert.rejects(
    settleActionIntent(root, ambiguous, 'unknown', 'h', true),
    { code: '23514' },
  );
  assert.equal((await row(ambiguous)).outcome, 'pending');
  await settle(ambiguous, 'unknown', false);
  assert.deepEqual(await row(ambiguous), {
    outcome: 'unknown',
    business_write_kind: 'create',
    write_observation: null,
  });
  assert.equal(await ledger(), 2, 'an unknown create stays in the ledger');
});
