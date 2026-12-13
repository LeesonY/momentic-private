import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { aggregate, run } from './verdict-by-version.mjs';

const project = '11111111-1111-4111-8111-111111111111';

test('task averages, unique cases and verdict shares have separate denominators', () => {
  const task = {
    task_id: 'a',
    case_id: 'c',
    version: 'mo.50',
    actions: 6,
    continuations: '2',
  };
  const report = aggregate([
    { ...task, status: 'issue_found', reason_code: 'FAILED' },
    { ...task, status: 'passed', reason_code: 'OBSERVED' },
    { ...task, task_id: 'b', actions: 0, continuations: null },
    { task_id: 'explorer', version: 'mo.50', case_id: null, actions: 3 },
  ]);
  assert.deepEqual(report, [
    {
      promptVersion: 'mo.50',
      tasks: 3,
      cases: 1,
      verdicts: 2,
      status: {
        issue_found: { count: 1, share: 0.5 },
        passed: { count: 1, share: 0.5 },
      },
      reasonCode: {
        FAILED: { count: 1, share: 0.5 },
        OBSERVED: { count: 1, share: 0.5 },
      },
      confirmation: { confirmed: 0, samples: 0, rate: null },
      avgActions: 3,
      avgContinuations: 2 / 3,
    },
  ]);
});

test('mixed sequences stay ordered and separate from single versions and unknowns', () => {
  const versions = [
    null,
    undefined,
    [],
    'auth.ai.1',
    '1.0',
    'mo.50',
    ['mo.49', 'mo.50'],
    ['mo.50', 'mo.49'],
    ['mo.49', 'mo.50', 'mo.49'],
  ];
  const groups = aggregate(
    versions.map((version, task_id) => ({ task_id, version })),
  );
  assert.deepEqual(
    Object.fromEntries(groups.map((g) => [g.promptVersion, g.tasks])),
    {
      unknown: 5,
      'mo.50': 1,
      'mixed: mo.49 → mo.50': 2,
      'mixed: mo.50 → mo.49': 1,
    },
  );
});

// Run the SELECT in memory. SQLite supports the same JSON operators but
// returns JSON text for -> and does not support PostgreSQL's :: casts.
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE jobs(id,project_id,run_id,case_id,role,status,finished_at,document,result);
    CREATE TABLE case_attempts(id,project_id,run_id,task_id,case_id,status);
    CREATE TABLE verdicts(id,project_id,attempt_id,case_id,valid,document);
    CREATE TABLE verdict_invalidations(project_id,verdict_id);
    CREATE TABLE steps(project_id,run_id,task_id,action_id,document);
    CREATE TABLE action_intents(id,task_id,auth_session_id);
    CREATE TABLE findings(id,project_id,run_id,case_id,original_attempt_id);
    CREATE TABLE reproductions(project_id,run_id,task_id,attempt_id,finding_id);
    INSERT INTO jobs VALUES
      ('src','${project}',1,'c','executor','succeeded','2025-01-01',NULL,'{"stage":"execute","promptVersion":"mo.49"}'),
      ('rep','${project}',1,'c','reproducer','succeeded','2025-01-02T00:00:00.000Z',NULL,'{"stage":"reproduce","promptVersion":"mo.50","agentContinuation":{"attempts":2}}'),
      ('retry','${project}',1,'c','reproducer','succeeded','2025-01-03',NULL,'{"stage":"reproduce","promptVersion":"mo.50"}'),
      ('no-link','${project}',1,'c','reproducer','succeeded','2025-01-03',NULL,'{"stage":"reproduce","promptVersion":"mo.50"}'),
      ('old','${project}',1,NULL,'explorer','succeeded',NULL,'{"summary":"explore"}',NULL),
      ('other','other',2,NULL,'explorer','succeeded','2025-01-03',NULL,'{"stage":"explore","promptVersion":["mo.49","mo.50"]}'),
      ('auth','${project}',1,NULL,'executor','succeeded','2025-01-03',NULL,'{"stage":"auth"}'),
      ('recover','${project}',1,'c','executor','succeeded','2025-01-03',NULL,'{"stage":"recover"}'),
      ('pending','${project}',1,'c','executor','running',NULL,NULL,'{"stage":"execute"}');
    INSERT INTO case_attempts VALUES
      (1,'${project}',1,'src','c','completed'), (2,'${project}',1,'rep','c','completed'),
      (3,'${project}',1,'retry','c','completed'), (4,'${project}',1,'no-link','c','completed'),
      (5,'${project}',1,'src','c','interrupted'), (6,'${project}',1,'src','c','completed');
    INSERT INTO verdicts VALUES
      (1,'${project}',1,'c',1,'{"status":"issue_found","reasonCode":"FAILED"}'),
      (2,'${project}',2,'c',1,'{"status":"blocked","reasonCode":"TIMEOUT"}'),
      (3,'${project}',3,'c',1,'{"status":"issue_found","reasonCode":"FAILED"}'),
      (4,'${project}',4,'c',1,'{"status":"issue_found","reasonCode":"FAILED"}'),
      (5,'${project}',5,'c',1,'{"status":"passed"}'), (6,'${project}',6,'c',0,'{"status":"passed"}');
    INSERT INTO findings VALUES ('f','${project}',1,'c',1);
    INSERT INTO reproductions VALUES ('${project}',1,'rep',2,'f'), ('${project}',1,'retry',3,'f');
    INSERT INTO action_intents VALUES (1,'rep',NULL), (2,'rep',NULL), (3,'rep','private');
    INSERT INTO steps VALUES
      ('${project}',1,'rep',1,'{"toolName":"click","status":"failed"}'),
      ('${project}',1,'rep',2,'{"toolName":"capture"}'),
      ('${project}',1,'rep',3,'{"toolName":"type_text"}');
  `);
  const query = (sql, [id, since, role]) => {
    assert.doesNotMatch(
      sql,
      /;|\b(?:insert|update|delete|drop|alter|create|set|call)\b/i,
    );
    assert.ok(!sql.includes(project));
    return db
      .prepare(sql.replace(/::(uuid|timestamptz|text|int)\b/g, ''))
      .all({ $1: id, $2: since, $3: role })
      .map((row) => ({ ...row, version: JSON.parse(row.version) }));
  };
  const report = async (...args) =>
    JSON.parse(await run(['--json', ...args], query));
  return { db, report };
}

test('SQL selects completed stages, filters projects and includes legacy explorers without verdicts', async (t) => {
  const { report } = fixture(t);
  const all = await report();
  assert.equal(all.length, 4);
  assert.equal(
    all.find((g) => g.promptVersion === 'mixed: mo.49 → mo.50').tasks,
    1,
  );
  const explorerGroups = await report('--role=explorer', '--project', project);
  assert.equal(explorerGroups.length, 1);
  const [explorer] = explorerGroups;
  assert.equal(explorer.promptVersion, 'unknown');
  assert.equal(explorer.cases, 0);
  assert.equal(explorer.verdicts, 0);
  assert.deepEqual(explorer.status, {});
  assert.deepEqual(
    await report(
      '--project',
      project,
      '--role',
      'explorer',
      '--since',
      '2025-01-01',
    ),
    [],
  );
  const executor = await report('--role', 'executor');
  assert.equal(executor.length, 1);
  assert.equal(executor[0].verdicts, 1);
  assert.equal(executor[0].confirmation.rate, null);
});

test('SQL follows each reproduction attempt to an older original outside the role/time filter', async (t) => {
  const { db, report } = fixture(t);
  const args = [
    '--project',
    project,
    '--role',
    'reproducer',
    '--since',
    '2025-01-02T08:00:00+08:00',
  ];
  const [group] = await report(...args);
  assert.equal(group.promptVersion, 'mo.50');
  assert.equal(group.tasks, 3);
  assert.equal(group.cases, 1);
  assert.equal(group.verdicts, 3);
  assert.deepEqual(group.reasonCode.FAILED, { count: 2, share: 2 / 3 });
  assert.equal(group.avgActions, 1 / 3);
  assert.equal(group.avgContinuations, 2 / 3);
  assert.deepEqual(group.confirmation, { confirmed: 1, samples: 2, rate: 0.5 });
  db.exec(`INSERT INTO verdict_invalidations VALUES ('${project}',3)`);
  const [invalidated] = await report(...args);
  assert.equal(invalidated.verdicts, 2);
  assert.equal(invalidated.tasks, 3);
  assert.deepEqual(invalidated.confirmation, {
    confirmed: 0,
    samples: 1,
    rate: 0,
  });
  db.exec(`INSERT INTO verdict_invalidations VALUES ('${project}',1)`);
  assert.equal((await report(...args))[0].confirmation.rate, null);
});

test('a reproduction linked to a passed original does not enter the confirmation denominator', async (t) => {
  const { db, report } = fixture(t);
  db.exec(`UPDATE verdicts SET document='{"status":"passed"}' WHERE id=1`);
  const [group] = await report('--role', 'reproducer');
  assert.equal(group.verdicts, 3);
  assert.equal(group.confirmation.samples, 0);
});

test('Markdown formats ratios, protects table cells, explains the denominator and handles empty results', async () => {
  const md = await run([], () => [
    {
      task_id: 1,
      version: 'mo.50',
      status: 'issue_found',
      reason_code: 'A|B\n<C>',
      linked: true,
    },
  ]);
  assert.ok(
    md.includes(
      '| mo.50 | 1 | 0 | 1 | issue_found 1 (100.00%) | A\\|B &lt;C> 1 (100.00%) | 1/1 (100.00%) | 0.00 | 0.00 |',
    ),
  );
  assert.match(
    md,
    /all linked reproduction verdicts following a valid issue_found/,
  );
  assert.match(await run([], () => []), /^\| promptVersion /);
});

test('CLI validates options before querying and supports help without DATABASE_URL', async () => {
  for (const args of [
    ['--role', 'auth'],
    ['--since', 'yesterday'],
    ['--since', '2025-02-29'],
    ['--project', 'bad'],
    ['--role'],
    ['--unknown'],
    ['extra'],
  ]) {
    await assert.rejects(
      run(args, () => assert.fail('unexpected query')),
      /--|positional/i,
    );
  }
  const cli = (...args) =>
    spawnSync(process.execPath, ['scripts/verdict-by-version.mjs', ...args], {
      cwd: new URL('..', import.meta.url),
      encoding: 'utf8',
      env: {},
    });
  const help = cli('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--project.*--since.*--role.*--json/);
  const missing = cli();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /DATABASE_URL is required/);
});
