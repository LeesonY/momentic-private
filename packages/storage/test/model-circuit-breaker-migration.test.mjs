import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  CLAIM_PROBE_LEASE_SECONDS,
  RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS,
  claimGateSql,
  claimTask,
  reconcileStaleModelOutageWaits,
  startHeldModelOutageWaits,
} from '../dist/index.js';

const migrationPath = new URL(
  '../migrations/048_model_profile_circuit_breakers.sql',
  import.meta.url,
);
const migrationSql = readFileSync(migrationPath, 'utf8');

function toSqlite(sql) {
  return sql
    .replace(
      /\s+FOR (?:(?:NO KEY )?UPDATE|SHARE)(?: OF [a-z,]+)?(?: SKIP LOCKED)?/g,
      '',
    )
    .replace(/::(?:jsonb|text|int|integer|boolean|timestamptz|uuid)\b/g, '')
    .replace(
      /clock_timestamp\(\)\+(\$\d+)\*interval '1 second'/g,
      'add_seconds(clock_timestamp(),$1)',
    )
    .replace(
      /\((\w+\.payload->>'updatedAt')\) \+ interval '45 seconds'/g,
      'add_seconds($1,45)',
    )
    .replace(/\bUPDATE (\w+) ([a-z])\s+SET/g, 'UPDATE $1 AS $2 SET');
}

function createSqliteHarness(t, initialIso = '2026-12-06T18:00:00.000Z') {
  let nowMs = Date.parse(initialIso);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('clock_timestamp', () => new Date(nowMs).toISOString());
  db.function('add_seconds', (at, seconds) =>
    new Date(Date.parse(at) + Number(seconds) * 1000).toISOString(),
  );
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, deleted_at TEXT);
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      status TEXT NOT NULL,
      phase TEXT NOT NULL,
      termination_reason TEXT,
      context_version INTEGER NOT NULL DEFAULT 1,
      execution_mode TEXT NOT NULL DEFAULT 'smoke',
      effective_config TEXT NOT NULL,
      auth_profile_id TEXT
    );
    CREATE TABLE run_budgets (
      run_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      limits TEXT NOT NULL,
      used TEXT NOT NULL,
      reserved TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE run_sessions (
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      document TEXT NOT NULL,
      PRIMARY KEY (project_id, run_id)
    );
    CREATE TABLE run_cases (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      document TEXT NOT NULL
    );
    CREATE TABLE auth_profiles (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      deleted_at TEXT,
      revoked INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE auth_profile_versions (
      project_id TEXT NOT NULL,
      auth_profile_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      document TEXT NOT NULL
    );
    CREATE TABLE input_requests (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      document TEXT NOT NULL
    );
    CREATE TABLE run_events (
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE TABLE budget_reservations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      task_id TEXT,
      kind TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      case_id TEXT,
      unique_key TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      attempt INTEGER NOT NULL DEFAULT 1,
      document TEXT NOT NULL,
      result TEXT,
      worker_id TEXT,
      lease_until TEXT,
      started_at TEXT,
      finished_at TEXT,
      fencing_token INTEGER NOT NULL DEFAULT 0,
      available_at TEXT NOT NULL
    );
    CREATE TABLE task_leases (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      worker_id TEXT NOT NULL,
      fencing_token INTEGER NOT NULL,
      token_hash TEXT NOT NULL,
      lease_until TEXT NOT NULL,
      released_at TEXT
    );
    CREATE TABLE model_profile_circuit_breakers (
      profile_id TEXT PRIMARY KEY,
      state TEXT NOT NULL DEFAULT 'closed' CHECK (state IN ('closed', 'open', 'half_open')),
      consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
      trip_count INTEGER NOT NULL DEFAULT 0 CHECK (trip_count >= 0),
      opened_at TEXT,
      cooldown_until TEXT,
      probe_task_id TEXT,
      probe_lease_until TEXT,
      last_error_code TEXT,
      last_http_status INTEGER,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE run_model_outage_waits (
      project_id TEXT NOT NULL,
      run_id TEXT PRIMARY KEY,
      profile_id TEXT,
      waiting_since TEXT,
      exhausted_at TEXT,
      waited_seconds INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    );
  `);

  const decodeRow = (row) =>
    Object.fromEntries(
      Object.entries(row).map(([k, v]) => [
        k,
        v === null
          ? null
          : ['document', 'result', 'effective_config'].includes(k) &&
              typeof v === 'string'
            ? JSON.parse(v)
            : ['started_at', 'finished_at', 'lease_until'].includes(k) &&
                typeof v === 'string'
              ? new Date(v)
              : ['budget_closed', 'expired', 'blocked'].includes(k)
                ? Boolean(v)
                : v,
      ]),
    );

  const client = {
    async query(sql, params = []) {
      const converted = toSqlite(sql);
      const stmt = db.prepare(converted);
      const bindings = Object.fromEntries(
        [...new Set(converted.match(/\$\d+/g) ?? [])].map((token) => {
          const val = params[Number(token.slice(1)) - 1];
          return [
            token,
            val instanceof Date
              ? val.toISOString()
              : typeof val === 'boolean'
                ? Number(val)
                : val !== null && typeof val === 'object'
                  ? JSON.stringify(val)
                  : val,
          ];
        }),
      );
      if (stmt.columns().length > 0) {
        const rows = stmt.all(bindings).map(decodeRow);
        return { rows, rowCount: rows.length };
      }
      const res = stmt.run(bindings);
      return { rows: [], rowCount: Number(res.changes) };
    },
  };

  return {
    db,
    client,
    now: () => nowMs,
    advanceMs: (delta) => {
      nowMs += delta;
    },
  };
}

test('048 migration: invariants, forced RLS with a hoisted is_admin(), no secret columns; gate SQL short-circuits while every breaker is closed', () => {
  for (const table of [
    'model_profile_circuit_breakers',
    'run_model_outage_waits',
  ]) {
    assert.match(migrationSql, new RegExp(`CREATE TABLE ${table}\\s*\\(`));
    assert.match(
      migrationSql,
      new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`),
    );
    assert.match(
      migrationSql,
      new RegExp(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO localqa_app;`,
      ),
    );
  }
  assert.match(
    migrationSql,
    /state text NOT NULL DEFAULT 'closed' CHECK \(state IN \('closed', 'open', 'half_open'\)\)/,
  );
  assert.match(migrationSql, /consecutive_failures integer NOT NULL DEFAULT 0/);
  // Per-row is_admin() calls made the claim gate scale with rows x breakers.
  const policies = migrationSql.match(/CREATE POLICY[\s\S]*?;/g) ?? [];
  assert.equal(policies.length, 8);
  for (const policy of policies) {
    assert.match(policy, /\(SELECT is_admin\(\)\)/);
    assert.doesNotMatch(policy, /FOR ALL/);
    assert.doesNotMatch(
      policy.replaceAll('(SELECT is_admin())', ''),
      /is_admin\(\)/,
    );
  }
  assert.doesNotMatch(migrationSql, /\b(secret|password|token|api_key)\b/i);
  const gate = claimGateSql(true);
  const guard = gate.indexOf(
    "EXISTS (SELECT 1 FROM model_profile_circuit_breakers WHERE state <> 'closed')",
  );
  assert.ok(guard > 0, 'uncorrelated breaker guard present');
  assert.ok(guard < gate.indexOf('FROM model_profile_circuit_breakers mb'));
  assert.match(gate, /run_model_outage_waits/);
  assert.doesNotMatch(claimGateSql(false), /model_profile_circuit_breakers/);
  // node-pg sends untyped parameters: a uuid column needs an explicit cast.
  assert.match(String(claimTask), /probe_task_id=\$2::uuid/);
});

test('claimTask withholds model-bound jobs while circuit is open and admits a single half-open probe after cooldown', async (t) => {
  const h = createSqliteHarness(t);
  const projectId = randomUUID();
  const runId = randomUUID();
  const profileId = randomUUID();
  h.db
    .prepare('INSERT INTO projects(id, deleted_at) VALUES (?, NULL)')
    .run(projectId);
  const effectiveConfig = {
    budget: { maxActiveSeconds: 600, concurrency: 4 },
    models: {
      coordinator: { profileId, version: 1 },
      explorer: { profileId, version: 1 },
      executor: { profileId, version: 1 },
      reproducer: { profileId, version: 1 },
      assertion: { profileId, version: 1 },
    },
  };
  h.db
    .prepare(
      `INSERT INTO runs(id,project_id,status,phase,termination_reason,context_version,execution_mode,effective_config)
       VALUES (?,?,?,?,?,?,?,?)`,
    )
    .run(
      runId,
      projectId,
      'running',
      'plan',
      null,
      1,
      'smoke',
      JSON.stringify(effectiveConfig),
    );
  h.db
    .prepare(
      'INSERT INTO run_budgets(run_id,project_id,limits,used) VALUES (?,?,?,?)',
    )
    .run(
      runId,
      projectId,
      JSON.stringify({ maxActiveSeconds: 600 }),
      JSON.stringify({ activeSeconds: 0 }),
    );

  const preflightId = '00000000-0000-4000-8000-000000000001';
  const planAId = '00000000-0000-4000-8000-000000000002';
  const planBId = '00000000-0000-4000-8000-000000000003';
  const seedJob = (id, role, summary) => {
    h.db
      .prepare(
        `INSERT INTO jobs(id,project_id,run_id,unique_key,role,status,attempt,document,available_at)
         VALUES (?,?,?,?,?,'queued',1,?,?)`,
      )
      .run(
        id,
        projectId,
        runId,
        `${runId}:${role}:${summary}:${id}`,
        role,
        JSON.stringify({
          id,
          runId,
          caseId: null,
          role,
          status: 'queued',
          attempt: 1,
          summary,
          elapsedSeconds: 0,
        }),
        new Date(h.now() - 1000).toISOString(),
      );
  };
  seedJob(preflightId, 'coordinator', 'preflight');
  seedJob(planAId, 'coordinator', 'plan');
  seedJob(planBId, 'coordinator', 'plan');

  // Open breaker with 60s cooldown.
  h.db
    .prepare(
      `INSERT INTO model_profile_circuit_breakers(
         profile_id,state,consecutive_failures,trip_count,opened_at,cooldown_until,updated_at
       ) VALUES (?,'open',3,1,?,?,?)`,
    )
    .run(
      profileId,
      new Date(h.now()).toISOString(),
      new Date(h.now() + 60_000).toISOString(),
      new Date(h.now()).toISOString(),
    );

  // Preflight does not invoke a model, so it still claims even while breaker is open.
  const preflightLease = await claimTask(
    h.client,
    { projectId, workerId: 'w-1' },
    45,
    { children: true, control: true },
    true,
  );
  assert.equal(preflightLease?.task.id, preflightId);

  // Both planning jobs remain queued while cooldown_until > clock_timestamp().
  const blockedClaim = await claimTask(
    h.client,
    { projectId, workerId: 'w-2' },
    45,
    { children: true, control: true },
    true,
  );
  assert.equal(blockedClaim, null);

  // Advance past cooldown_until: exactly ONE job claims as the half-open probe.
  h.advanceMs(61_000);
  const probeLease = await claimTask(
    h.client,
    { projectId, workerId: 'w-2' },
    45,
    { children: true, control: true },
    true,
  );
  assert.ok(probeLease);
  assert.equal(probeLease.task.id, planAId);

  const breakerAfterProbe = h.db
    .prepare(
      'SELECT state, probe_task_id, probe_lease_until FROM model_profile_circuit_breakers WHERE profile_id=?',
    )
    .get(profileId);
  assert.equal(breakerAfterProbe.state, 'half_open');
  assert.equal(breakerAfterProbe.probe_task_id, planAId);
  assert.equal(
    Date.parse(breakerAfterProbe.probe_lease_until) - h.now(),
    CLAIM_PROBE_LEASE_SECONDS * 1000,
  );

  // Second concurrent worker cannot claim planB while planA's half-open probe lease is live.
  const secondDuringProbe = await claimTask(
    h.client,
    { projectId, workerId: 'w-3' },
    45,
    { children: true, control: true },
    true,
  );
  assert.equal(secondDuringProbe, null);

  // The run has used its whole outage wait: the open breaker stops holding it,
  // so its work takes the ordinary failure path.
  h.db
    .prepare(
      "UPDATE model_profile_circuit_breakers SET state='open',cooldown_until=?,probe_task_id=NULL,probe_lease_until=NULL WHERE profile_id=?",
    )
    .run(new Date(h.now() + 300_000).toISOString(), profileId);
  h.db
    .prepare(
      'INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waited_seconds) VALUES (?,?,?,?)',
    )
    .run(projectId, runId, profileId, RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS);
  const released = await claimTask(
    h.client,
    { projectId, workerId: 'w-4' },
    45,
    { children: true, control: true },
    true,
  );
  assert.equal(released?.task.id, planBId);
});

test('startHeldModelOutageWaits guards ON CONFLICT DO UPDATE on breaker state <> closed', () => {
  const source = String(startHeldModelOutageWaits);
  assert.match(source, /mb\.state <> 'closed'/);
  assert.match(
    source,
    /WHERE run_model_outage_waits\.waiting_since IS NULL[\s\S]*model_profile_circuit_breakers cb[\s\S]*cb\.profile_id=EXCLUDED\.profile_id AND cb\.state <> 'closed'/,
  );
});

test('reconcileStaleModelOutageWaits clears closed-breaker, missing-breaker, and terminal-run waits without inflating waited_seconds, while keeping active open waits', async (t) => {
  const h = createSqliteHarness(t);
  const projectId = randomUUID();
  const otherProjectId = randomUUID();
  const closedProfileId = randomUUID();
  const openProfileId = randomUUID();
  const missingProfileId = randomUUID();

  for (const pid of [projectId, otherProjectId])
    h.db
      .prepare('INSERT INTO projects(id, deleted_at) VALUES (?, NULL)')
      .run(pid);

  h.db
    .prepare(
      `INSERT INTO model_profile_circuit_breakers(profile_id,state,consecutive_failures,trip_count,updated_at)
       VALUES (?,'closed',0,0,?)`,
    )
    .run(closedProfileId, new Date(h.now() - 3_600_000).toISOString());
  h.db
    .prepare(
      `INSERT INTO model_profile_circuit_breakers(profile_id,state,consecutive_failures,trip_count,opened_at,cooldown_until,updated_at)
       VALUES (?,'open',3,1,?,?,?)`,
    )
    .run(
      openProfileId,
      new Date(h.now() - 60_000).toISOString(),
      new Date(h.now() + 240_000).toISOString(),
      new Date(h.now() - 60_000).toISOString(),
    );

  const seedRunAndWait = ({
    pid = projectId,
    status = 'running',
    profileId,
    waitedSeconds = 0,
    waitingSinceOffsetMs = -3_900_000,
    exhaustedAtOffsetMs = -300_000,
  }) => {
    const runId = randomUUID();
    h.db
      .prepare(
        `INSERT INTO runs(id,project_id,status,phase,termination_reason,context_version,execution_mode,effective_config)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(runId, pid, status, 'execute', null, 1, 'smoke', '{}');
    h.db
      .prepare(
        `INSERT INTO run_model_outage_waits(project_id,run_id,profile_id,waiting_since,exhausted_at,waited_seconds,updated_at)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(
        pid,
        runId,
        profileId,
        new Date(h.now() + waitingSinceOffsetMs).toISOString(),
        new Date(h.now() + exhaustedAtOffsetMs).toISOString(),
        waitedSeconds,
        new Date(h.now() + waitingSinceOffsetMs).toISOString(),
      );
    return runId;
  };

  // 1) Active run with expired orphan wait on a closed breaker -> must clear without inflating waited_seconds.
  const closedStaleRun = seedRunAndWait({
    profileId: closedProfileId,
    waitedSeconds: 45,
  });
  // 2) Active run with orphan wait whose breaker row does not exist -> must clear.
  const missingBreakerRun = seedRunAndWait({
    profileId: missingProfileId,
    waitedSeconds: 12,
  });
  // 3) Terminal run with active wait on an OPEN breaker -> must clear.
  const terminalOpenRun = seedRunAndWait({
    status: 'completed',
    profileId: openProfileId,
    waitedSeconds: 30,
    waitingSinceOffsetMs: -60_000,
    exhaustedAtOffsetMs: 3_540_000,
  });
  // 4) Active run legitimately waiting on an OPEN breaker -> must remain intact.
  const activeOpenRun = seedRunAndWait({
    profileId: openProfileId,
    waitedSeconds: 20,
    waitingSinceOffsetMs: -60_000,
    exhaustedAtOffsetMs: 3_540_000,
  });
  // 5) Stale wait in another project -> untouched by this project's tick.
  const otherProjectRun = seedRunAndWait({
    pid: otherProjectId,
    profileId: closedProfileId,
    waitedSeconds: 0,
  });

  const cleared = await reconcileStaleModelOutageWaits(h.client, projectId);
  assert.equal(cleared, 3);

  const rowOf = (runId) => ({
    ...h.db
      .prepare(
        'SELECT waiting_since, exhausted_at, waited_seconds FROM run_model_outage_waits WHERE run_id=?',
      )
      .get(runId),
  });

  assert.deepEqual(rowOf(closedStaleRun), {
    waiting_since: null,
    exhausted_at: null,
    waited_seconds: 45,
  });
  assert.deepEqual(rowOf(missingBreakerRun), {
    waiting_since: null,
    exhausted_at: null,
    waited_seconds: 12,
  });
  assert.deepEqual(rowOf(terminalOpenRun), {
    waiting_since: null,
    exhausted_at: null,
    waited_seconds: 30,
  });
  assert.ok(rowOf(activeOpenRun).waiting_since);
  assert.ok(rowOf(activeOpenRun).exhausted_at);
  assert.equal(rowOf(activeOpenRun).waited_seconds, 20);
  assert.ok(rowOf(otherProjectRun).waiting_since);
});
