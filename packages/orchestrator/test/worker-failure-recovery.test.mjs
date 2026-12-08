import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import {
  Coordinator,
  PLAN_ATTEMPT_LIMIT,
  PLAN_RETRY_DELAYS_SECONDS,
  deferTaskForModelOutage,
} from '../dist/index.js';
import { sessionFixture } from './fixtures/session.mjs';

const businessWriteMigration = readFileSync(
  new URL(
    '../../storage/migrations/046_business_write_intents.sql',
    import.meta.url,
  ),
  'utf8',
);

function createSqliteStopTaskFixture(
  t,
  { terminationReason = 'worker_failure', round = 9 } = {},
) {
  const base = sessionFixture({
    phase: 'plan',
    status: 'running',
    terminationReason,
  });
  const { run } = base;
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());

  db.exec(`
    CREATE TABLE runs(
      id PRIMARY KEY,
      project_id,
      status,
      phase,
      termination_reason,
      completion,
      version INTEGER NOT NULL DEFAULT 1,
      context_version INTEGER NOT NULL DEFAULT 1,
      effective_config,
      updated_at
    );
    CREATE TABLE run_budgets(run_id PRIMARY KEY, project_id, limits, used, reserved);
    CREATE TABLE budget_reservations(
      id PRIMARY KEY,
      project_id,
      run_id,
      task_id,
      request_id,
      fencing_token,
      kind,
      reserved,
      status,
      charged
    );
    CREATE TABLE jobs(
      id PRIMARY KEY,
      project_id,
      run_id,
      case_id,
      unique_key UNIQUE,
      role,
      status DEFAULT 'queued',
      attempt INTEGER DEFAULT 1,
      document,
      result,
      result_hash,
      fencing_token INTEGER DEFAULT 1,
      worker_id,
      lease_until,
      started_at,
      finished_at,
      available_at DEFAULT '1970-01-01T00:00:00.000Z'
    );
    CREATE TABLE task_leases(
      id,
      project_id,
      task_id,
      worker_id,
      fencing_token INTEGER,
      lease_until,
      token_hash,
      released_at,
      PRIMARY KEY(task_id, fencing_token)
    );
    CREATE TABLE case_attempts(
      id PRIMARY KEY,
      project_id,
      run_id,
      case_id,
      task_id,
      status,
      started_at,
      finished_at
    );
    CREATE TABLE steps(id, project_id, run_id, task_id, action_id, seq, document);
    CREATE TABLE action_intents(
      id PRIMARY KEY,
      project_id,
      run_id,
      task_id,
      auth_session_id,
      tool_call,
      outcome,
      execution_state,
      fencing_token
    );
    CREATE TABLE auth_otp_challenges(
      input_id,
      project_id,
      run_id,
      task_id,
      status,
      ciphertext,
      nonce,
      auth_tag,
      key_version
    );
    CREATE TABLE input_requests(id, project_id, run_id, document, version);
    CREATE TABLE auth_execution_sessions(
      id,
      project_id,
      run_id,
      task_id,
      status,
      ended_at,
      end_reason
    );
    CREATE TABLE auth_profile_run_locks(
      id,
      project_id,
      run_id,
      phase,
      status,
      released_at,
      release_reason
    );
    CREATE TABLE model_requests(
      project_id,
      task_id,
      reservation_id,
      status,
      redacted_diagnostic
    );
    CREATE TABLE run_events(
      project_id,
      run_id,
      seq INTEGER,
      type,
      payload,
      PRIMARY KEY(run_id, seq)
    );
    CREATE TABLE audit_log(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id,
      actor_id,
      action,
      object_id,
      result,
      redacted_summary,
      created_at
    );
  `);
  db.exec(businessWriteMigration);
  db.function('clock_timestamp', () => '2026-12-07T01:00:00.000Z');
  db.function('actor_id', () => run.creatorId);

  db.prepare(
    `INSERT INTO runs(id, project_id, status, phase, termination_reason, completion, version, context_version, effective_config, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, 1, 1, ?, '2026-12-07T01:00:00.000Z')`,
  ).run(
    run.id,
    run.projectId,
    run.status,
    run.phase,
    terminationReason,
    run.completion,
    JSON.stringify(run.effectiveConfig),
  );
  db.prepare(
    `INSERT INTO run_budgets(run_id, project_id, limits, used, reserved)
     VALUES(?, ?, ?, ?, '{}')`,
  ).run(
    run.id,
    run.projectId,
    JSON.stringify(run.effectiveConfig.budget),
    JSON.stringify(run.budgetUsed),
  );

  let eventSeq = 0;
  const rows = (items = []) => ({ rows: items, rowCount: items.length });
  const decodeJob = (raw) => ({
    ...raw,
    document:
      typeof raw.document === 'string'
        ? JSON.parse(raw.document)
        : raw.document,
    result:
      typeof raw.result === 'string' ? JSON.parse(raw.result) : raw.result,
  });

  const client = {
    async query(sql, params = []) {
      if (sql === 'SELECT is_admin() AS allowed') {
        return rows([{ allowed: true }]);
      }
      if (sql.includes('SELECT CASE WHEN is_admin()')) {
        return rows([{ role: 'admin' }]);
      }
      if (sql.includes('SELECT event_seq FROM runs')) {
        return rows([{ event_seq: String(eventSeq) }]);
      }
      if (sql.includes('UPDATE runs SET event_seq')) {
        return rows();
      }
      if (sql.includes('INSERT INTO run_events')) {
        eventSeq = Number(params[2]);
        db.prepare('INSERT INTO run_events VALUES(?, ?, ?, ?, ?)').run(
          params[0],
          params[1],
          params[2],
          params[3],
          JSON.stringify(params[4]),
        );
        return rows();
      }
      if (sql.startsWith("SELECT jsonb_build_object('id',id")) {
        const persisted = db
          .prepare('SELECT * FROM runs WHERE project_id=? AND id=?')
          .get(params[0], params[1]);
        return rows(
          persisted
            ? [
                {
                  dto: {
                    ...run,
                    status: persisted.status,
                    phase: persisted.phase,
                    terminationReason: persisted.termination_reason,
                    completion: persisted.completion,
                    version: persisted.version,
                    contextVersion: persisted.context_version,
                    effectiveConfig: JSON.parse(persisted.effective_config),
                    updatedAt: persisted.updated_at,
                  },
                },
              ]
            : [],
        );
      }
      if (
        sql.startsWith(
          'UPDATE runs SET status=$3,phase=$4,termination_reason=$5',
        )
      ) {
        db.prepare(
          `UPDATE runs SET status=?, phase=?, termination_reason=?, completion=?, version=version+1
           WHERE project_id=? AND id=?`,
        ).run(params[2], params[3], params[4], params[5], params[0], params[1]);
        return rows();
      }
      if (sql.includes('SELECT count(*)::int AS n FROM jobs')) {
        const all = db
          .prepare(
            'SELECT role, result, unique_key FROM jobs WHERE project_id=? AND run_id=? AND role=?',
          )
          .all(params[0], params[1], params[2]);
        const n = all.filter((item) => {
          const parsed = JSON.parse(item.result ?? '{}');
          const contextVersion = /:v(\d+):\d+$/u.exec(item.unique_key)?.[1];
          return (
            parsed.stage === params[3] &&
            contextVersion === String(params[4]) &&
            (params[5] === null ||
              String(parsed.sessionRound) === String(params[5]))
          );
        }).length;
        return rows([{ n }]);
      }
      if (sql.includes('SELECT id FROM jobs WHERE unique_key=$1')) {
        return rows(
          db.prepare('SELECT id FROM jobs WHERE unique_key=?').all(params[0]),
        );
      }
      if (sql.includes('INSERT INTO jobs(')) {
        db.prepare(
          `INSERT OR IGNORE INTO jobs(id, project_id, run_id, case_id, unique_key, role, attempt, document, result)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          params[0],
          params[1],
          params[2],
          params[3],
          params[4],
          params[5],
          params[6],
          JSON.stringify(params[7]),
          JSON.stringify(params[8]),
        );
        return rows([{ id: params[0] }]);
      }
      if (sql.includes('make_interval(secs => $3)')) {
        db.prepare(
          "UPDATE jobs SET available_at=? WHERE project_id=? AND id=? AND status='queued'",
        ).run(`+${params[2]}s`, params[0], params[1]);
        return rows();
      }
      if (sql.includes('UPDATE jobs SET status=$2')) {
        db.prepare(
          "UPDATE jobs SET status=?, lease_until=NULL, finished_at='2026-12-07T01:00:05.000Z' WHERE id=?",
        ).run(params[1], params[0]);
        return rows();
      }
      if (sql.includes('INSERT INTO audit_log(')) return rows();
      if (sql.includes('UPDATE task_leases SET released_at')) {
        return rows();
      }
      if (
        sql.includes('auth_otp_challenges') ||
        sql.includes('input_requests') ||
        sql.includes('action_intents') ||
        sql.includes('auth_execution_sessions') ||
        sql.includes('auth_profile_run_locks') ||
        sql.includes('UPDATE steps') ||
        sql.includes('UPDATE case_attempts') ||
        sql.includes('budget_reservations') ||
        sql.includes('model_requests')
      ) {
        return rows();
      }
      throw new Error(`Unhandled SQL in stopTask fixture: ${sql}`);
    },
  };

  const coordinator = new Coordinator({
    db: {
      actor: async (_actor, fn) => fn(client),
    },
    vault: {},
    serviceActor: { userId: run.creatorId },
  });
  coordinator.pulse = async () => {};
  coordinator.authExecution.endTaskSignIn = async () => {};

  const scope = { projectId: run.projectId, workerId: 'worker-p7' };
  const seedPlannerAttempt = (attempt) => {
    const id = randomUUID();
    const target =
      attempt === 1
        ? `session:${round}`
        : `session:${round}:retry:${attempt - 1}`;
    const uniqueKey = `${run.id}:coordinator:plan:${target}:v1:${attempt}`;
    const document = parseContract('Task', {
      id,
      runId: run.id,
      caseId: null,
      role: 'coordinator',
      status: 'running',
      attempt,
      summary: 'plan',
      elapsedSeconds: 0,
    });
    const result = { stage: 'plan', sessionRound: round };
    db.prepare(
      `INSERT INTO jobs(id, project_id, run_id, case_id, unique_key, role, status, attempt, document, result, fencing_token, worker_id)
       VALUES(?, ?, ?, NULL, ?, 'coordinator', 'running', ?, ?, ?, 1, ?)`,
    ).run(
      id,
      run.projectId,
      run.id,
      uniqueKey,
      attempt,
      JSON.stringify(document),
      JSON.stringify(result),
      scope.workerId,
    );
    const jobRow = decodeJob(
      db.prepare('SELECT * FROM jobs WHERE id=?').get(id),
    );
    coordinator.validateLease = async () => {
      const currentDto = (
        await client.query("SELECT jsonb_build_object('id',id", [
          run.projectId,
          run.id,
        ])
      ).rows[0].dto;
      return { job: jobRow, run: currentDto };
    };
    return {
      job: jobRow,
      proof: {
        taskId: id,
        fencingToken: 1,
        leaseToken: 'lease-tok',
        contextVersion: 1,
      },
    };
  };

  return {
    db,
    run,
    scope,
    coordinator,
    seedPlannerAttempt,
    persistedRun: () => db.prepare('SELECT * FROM runs WHERE id=?').get(run.id),
    queuedRetries: () =>
      db
        .prepare(
          "SELECT * FROM jobs WHERE run_id=? AND role='coordinator' AND status='queued' ORDER BY attempt",
        )
        .all(run.id)
        .map(decodeJob),
  };
}

function wireStatefulFinalize(f) {
  f.coordinator.change = async (
    _client,
    current,
    status,
    phase = current.phase,
    reason = current.terminationReason,
    done = current.completion,
  ) => {
    f.state.changes.push({ status, phase, reason, done });
    Object.assign(f.run, {
      status,
      phase,
      terminationReason: reason,
      completion: done,
      version: current.version + 1,
    });
    return f.run;
  };
  const baseQuery = f.client.query.bind(f.client);
  f.client.query = async (sql, params = []) => {
    // Coordinator.hasUnresolvedWorkerFailure: the final valid verdict of each
    // interrupted case and the task that wrote it.
    if (sql.includes('AS source_stage')) {
      const rows = params[2].map((caseId) => {
        const latest = f.state.attempts
          .filter(
            (a) =>
              a.caseId === caseId &&
              f.state.jobs.get(a.jobId).role !== 'reproducer',
          )
          .sort((a, b) => b.number - a.number)[0];
        const verdict = latest?.valid ? latest.verdict : null;
        const source = verdict ? f.state.jobs.get(latest.jobId) : null;
        return {
          case_id: caseId,
          verdict_id: verdict?.id ?? null,
          reason_code: verdict?.reasonCode ?? null,
          source_role: source?.role ?? null,
          source_stage: source?.document.summary ?? null,
        };
      });
      return { rows, rowCount: rows.length };
    }
    if (
      sql.includes('LEFT JOIN final_valid_verdicts') &&
      !sql.includes('c.document AS definition')
    ) {
      const rows = [...f.state.cases.values()].map((def) => {
        const rec = f.currentCase(def);
        return {
          id: def.id,
          status: rec.verdict?.status ?? null,
          started: rec.outcome !== 'not_run',
        };
      });
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith('UPDATE auth_profile_run_locks')) {
      return { rows: [], rowCount: 0 };
    }
    return baseQuery(sql, params);
  };
}

test('P7 (550bd3e4): prior worker_failure never skips coordinator transient MODEL_TIMEOUT / SERVICE_UNAVAILABLE retries up to PLAN_ATTEMPT_LIMIT', async (t) => {
  const fx = createSqliteStopTaskFixture(t, {
    terminationReason: 'worker_failure',
    round: 9,
  });

  // Attempts 1, 2, 3 hit transient failures while runs.termination_reason is 'worker_failure'
  const codes = ['MODEL_TIMEOUT', 'SERVICE_UNAVAILABLE', 'RATE_LIMITED'];
  for (let i = 0; i < PLAN_ATTEMPT_LIMIT - 1; i++) {
    // Mark any prior queued retry as running via seed or update
    const existingQueued = fx.queuedRetries();
    let proof;
    if (i === 0) {
      ({ proof } = fx.seedPlannerAttempt(1));
    } else {
      const retryJob = existingQueued.at(-1);
      assert.ok(retryJob, `expected queued retry for attempt ${i + 1}`);
      fx.db
        .prepare("UPDATE jobs SET status='running' WHERE id=?")
        .run(retryJob.id);
      fx.coordinator.validateLease = async () => ({
        job: { ...retryJob, status: 'running' },
        run: {
          ...fx.run,
          terminationReason: fx.persistedRun().termination_reason,
        },
      });
      proof = {
        taskId: retryJob.id,
        fencingToken: 1,
        leaseToken: 'lease-tok',
        contextVersion: 1,
      };
    }

    await fx.coordinator.stopTask(fx.scope, proof, 'model_failure', {
      code: codes[i],
      outcome: 'timeout',
    });

    // Must NOT flip runs.termination_reason to 'model_failure' before exhausting retries!
    assert.equal(fx.persistedRun().termination_reason, 'worker_failure');
    const retries = fx.queuedRetries();
    assert.equal(retries.length, 1);
    assert.equal(retries[0].attempt, i + 2);
    assert.equal(retries[0].available_at, `+${PLAN_RETRY_DELAYS_SECONDS[i]}s`);
  }

  // Attempt 4 (PLAN_ATTEMPT_LIMIT) exhausts retries -> transitions to stopping 'model_failure'
  const finalRetry = fx.queuedRetries()[0];
  fx.db
    .prepare("UPDATE jobs SET status='running' WHERE id=?")
    .run(finalRetry.id);
  fx.coordinator.validateLease = async () => ({
    job: { ...finalRetry, status: 'running' },
    run: {
      ...fx.run,
      terminationReason: fx.persistedRun().termination_reason,
    },
  });
  await fx.coordinator.stopTask(
    fx.scope,
    {
      taskId: finalRetry.id,
      fencingToken: 1,
      leaseToken: 'lease-tok',
      contextVersion: 1,
    },
    'model_failure',
    { code: 'MODEL_TIMEOUT', outcome: 'timeout' },
  );
  assert.equal(fx.persistedRun().termination_reason, 'model_failure');
  assert.equal(fx.queuedRetries().length, 0);
});

test('P7 (3f6ea0cc): an interrupted case retried to a passing verdict clears worker_failure; the run finishes completed / normal / complete', async () => {
  const f = sessionFixture({
    phase: 'execute',
    status: 'running',
    terminationReason: 'worker_failure',
  });
  wireStatefulFinalize(f);
  f.state.jobs.delete(f.manager.id);

  // Case 1: attempt 1 interrupted -> attempt 2 recover (WORKER_INTERRUPTED) -> attempt 3 execute passed
  const c1 = f.addCase('not_run', { title: '用户管理查询' });
  const c1Int = f.addJob(c1.definition.id, {
    role: 'executor',
    stage: 'execute',
    status: 'interrupted',
    attempt: 1,
  });
  f.addAttempt(c1.definition, {
    job: c1Int,
    outcome: null,
    number: 1,
  });
  const c1Rec = f.addJob(c1.definition.id, {
    role: 'executor',
    stage: 'recover',
    status: 'succeeded',
    attempt: 2,
  });
  const recAttempt = f.addAttempt(c1.definition, {
    job: c1Rec,
    outcome: 'inconclusive',
    summary: 'Prior Worker interrupted',
    number: 2,
  });
  recAttempt.verdict.reasonCode = 'WORKER_INTERRUPTED';

  // Before Case 1 is retried, reconcileWorkerFailure must keep 'worker_failure'
  await f.coordinator.reconcileWorkerFailure(f.client, f.run);
  assert.equal(f.run.terminationReason, 'worker_failure');

  // Cases 2 and 3 pass normally
  const c2 = f.addCase('passed', { title: '角色筛选验证' });
  const c3 = f.addCase('passed', { title: '重置筛选验证' });

  // Case 1 retried on attempt 3 and passes!
  const c1Retry = f.addJob(c1.definition.id, {
    role: 'executor',
    stage: 'execute',
    status: 'succeeded',
    attempt: 3,
  });
  f.addAttempt(c1.definition, {
    job: c1Retry,
    outcome: 'passed',
    summary: '重跑通过',
    number: 3,
  });

  // Mid-run reconciliation clears stale 'worker_failure' back to null
  const reconciled = await f.coordinator.reconcileWorkerFailure(
    f.client,
    f.run,
  );
  assert.equal(reconciled.terminationReason, null);
  assert.equal(f.run.terminationReason, null);

  // Even if advance/finalize is entered with stale terminationReason='worker_failure' (defensive path),
  // SessionAgent.advance + Coordinator.finalize resolves to completed / normal / complete!
  f.run.terminationReason = 'worker_failure';
  f.state.session.round = 2;
  f.state.session.status = 'finalizing';
  f.state.session.summary = '三条核心用例验证全部通过。';
  f.state.session.reviewedTaskIds = [
    c1Int.id,
    c1Rec.id,
    c1Retry.id,
    ...[...f.state.jobs.values()].map((j) => j.id),
  ];
  f.addJob(null, {
    role: 'finalizer',
    stage: 'finalize',
    status: 'succeeded',
    attempt: 1,
  });

  await f.agent.advance(f.client, f.run, [...f.state.jobs.values()]);
  assert.equal(f.run.status, 'completed');
  assert.equal(f.run.terminationReason, 'normal');
  assert.equal(f.run.completion, 'complete');
  assert.equal(
    f.state.session.coverageGaps.some((gap) => gap.includes('worker_failure')),
    false,
  );
  assert.ok(c2 && c3);
});

test('P7 terminal semantics (as model_failure and P1 setup_failure): a zero-progress unrecovered worker_failure ends failed / worker_failure / none; a re-explored entry finishes normal and falls to setup_failure; a lost exploration counts as recovered only after later-round work succeeded', async () => {
  // Part A: round-1 explorer crashed, the round-2 planner that reviewed it
  // crashed too. Nothing replaced the lost work and nothing was tested:
  // failed / worker_failure / none (like a zero-progress model_failure).
  const unrecovered = sessionFixture({
    phase: 'plan',
    status: 'running',
    terminationReason: 'worker_failure',
  });
  wireStatefulFinalize(unrecovered);
  unrecovered.state.jobs.delete(unrecovered.manager.id);
  unrecovered.state.session.exploredUrls = [];
  unrecovered.state.session.summary = '';
  unrecovered.addJob(null, {
    role: 'coordinator',
    stage: 'plan',
    status: 'succeeded',
    attempt: 1,
    result: { sessionRound: 1 },
  });
  const crashedExp = unrecovered.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'interrupted',
    attempt: 1,
  });
  crashedExp.unique_key = `${unrecovered.run.id}:explorer:explore:session:1:abc:v1:1`;
  unrecovered.addJob(null, {
    role: 'coordinator',
    stage: 'plan',
    status: 'interrupted',
    attempt: 1,
    result: { sessionRound: 2 },
  });
  unrecovered.state.session.round = 2;
  unrecovered.state.session.status = 'reviewing';
  unrecovered.state.session.reviewedTaskIds = [crashedExp.id];

  await unrecovered.agent.advance(unrecovered.client, unrecovered.run, [
    ...unrecovered.state.jobs.values(),
  ]);
  assert.equal(unrecovered.run.status, 'failed');
  assert.equal(unrecovered.run.terminationReason, 'worker_failure');
  assert.equal(unrecovered.run.completion, 'none');
  assert.ok(
    unrecovered.state.session.coverageGaps.some((gap) =>
      gap.includes('worker_failure'),
    ),
  );

  // Part B: round-1 explorer interrupted, round 2 explored the same entry
  // again (site unreachable, no reachable page) -> worker_failure is cleared
  // and P1 turns the zero-progress normal finish into failed / setup_failure.
  const recovered = sessionFixture({
    phase: 'finalize',
    status: 'running',
    terminationReason: 'worker_failure',
  });
  wireStatefulFinalize(recovered);
  recovered.state.jobs.delete(recovered.manager.id);
  recovered.state.session.exploredUrls = [];
  const exp1 = recovered.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'interrupted',
    attempt: 1,
    result: { entryUrl: recovered.run.targetUrl },
  });
  exp1.unique_key = `${recovered.run.id}:explorer:explore:session:1:abc:v1:1`;
  const exp2 = recovered.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'succeeded',
    attempt: 2,
    result: { entryUrl: recovered.run.targetUrl, warnings: ['ACTION_TIMEOUT'] },
  });
  exp2.unique_key = `${recovered.run.id}:explorer:explore:session:2:abc:v1:2`;
  recovered.state.session.round = 3;
  recovered.state.session.status = 'finalizing';
  recovered.state.session.reviewedTaskIds = [exp2.id];
  recovered.addJob(null, {
    role: 'finalizer',
    stage: 'finalize',
    status: 'succeeded',
    attempt: 1,
  });

  await recovered.coordinator.reconcileWorkerFailure(
    recovered.client,
    recovered.run,
  );
  assert.equal(recovered.run.terminationReason, null);

  await recovered.agent.advance(recovered.client, recovered.run, [
    ...recovered.state.jobs.values(),
  ]);
  assert.equal(recovered.run.status, 'failed');
  assert.equal(recovered.run.terminationReason, 'setup_failure');
  assert.equal(recovered.run.completion, 'none');
  assert.equal(
    recovered.state.session.coverageGaps.some((gap) =>
      gap.includes('worker_failure'),
    ),
    false,
  );

  // Part C: round-1 case passed, round-2 explorer crashed, the round-3
  // planner reviewed the lost exploration and succeeded. Only when work
  // dispatched after the loss also succeeded did the session progress past
  // it: completed / normal / complete. A review alone (round 3 finished at
  // once) or no review keeps completed / worker_failure / partial.
  const movedPast = (reviewed, laterCase) => {
    const f = sessionFixture({
      phase: 'finalize',
      status: 'running',
      terminationReason: 'worker_failure',
    });
    wireStatefulFinalize(f);
    f.state.jobs.delete(f.manager.id);
    const r1Case = f.addCase('passed', { title: 'Round 1 已通过用例' });
    f.state.session.history = [
      {
        round: 1,
        reason: 'r1',
        caseIds: [r1Case.definition.id],
        exploreTargets: [],
      },
    ];
    const r2Exp = f.addJob(null, {
      role: 'explorer',
      stage: 'explore',
      status: 'interrupted',
      attempt: 1,
    });
    r2Exp.unique_key = `${f.run.id}:explorer:explore:session:2:def:v1:1`;
    f.addJob(null, {
      role: 'coordinator',
      stage: 'plan',
      status: 'succeeded',
      attempt: 1,
      result: { sessionRound: 3 },
    });
    if (laterCase) {
      const r3Case = f.addCase('not_run', { title: 'Round 3 补测用例' });
      const r3Job = f.addJob(r3Case.definition.id, {
        role: 'executor',
        stage: 'execute',
        status: 'succeeded',
        attempt: 1,
      });
      f.addAttempt(r3Case.definition, { job: r3Job, outcome: 'passed' });
      f.state.session.history.push({
        round: 3,
        reason: 'r3',
        caseIds: [r3Case.definition.id],
        exploreTargets: [],
      });
    }
    f.state.session.round = 3;
    f.state.session.status = 'finalizing';
    f.state.session.summary = '用例通过。';
    f.state.session.reviewedTaskIds = reviewed ? [r2Exp.id] : [];
    f.addJob(null, {
      role: 'finalizer',
      stage: 'finalize',
      status: 'succeeded',
      attempt: 1,
    });
    return f;
  };
  const past = movedPast(true, true);
  await past.coordinator.reconcileWorkerFailure(past.client, past.run);
  assert.equal(past.run.terminationReason, null);
  await past.agent.advance(past.client, past.run, [
    ...past.state.jobs.values(),
  ]);
  assert.equal(past.run.status, 'completed');
  assert.equal(past.run.terminationReason, 'normal');
  assert.equal(past.run.completion, 'complete');

  for (const [reviewed, laterCase] of [
    [true, false],
    [false, true],
  ]) {
    const kept = movedPast(reviewed, laterCase);
    await kept.coordinator.reconcileWorkerFailure(kept.client, kept.run);
    assert.equal(kept.run.terminationReason, 'worker_failure');
    await kept.agent.advance(kept.client, kept.run, [
      ...kept.state.jobs.values(),
    ]);
    assert.equal(kept.run.status, 'completed');
    assert.equal(kept.run.terminationReason, 'worker_failure');
    assert.equal(kept.run.completion, 'partial');
  }
});

test('P7 terminal semantics: an unrecovered worker_failure with progress stays completed / worker_failure / partial (unknown business write, unretried WORKER_INTERRUPTED case, planner crash after exploration with a server-side fallback summary)', async () => {
  // 1) Interrupted task left unknown business write -> keeps worker_failure even if a later attempt succeeded
  const withUnknownWrite = sessionFixture({
    phase: 'execute',
    status: 'running',
    terminationReason: 'worker_failure',
  });
  wireStatefulFinalize(withUnknownWrite);
  withUnknownWrite.state.jobs.delete(withUnknownWrite.manager.id);
  const writeCase = withUnknownWrite.addCase('not_run');
  const writeInt = withUnknownWrite.addJob(writeCase.definition.id, {
    role: 'executor',
    stage: 'execute',
    status: 'interrupted',
    attempt: 1,
  });
  withUnknownWrite.addAttempt(writeCase.definition, {
    job: writeInt,
    outcome: null,
    number: 1,
  });
  const writeLater = withUnknownWrite.addJob(writeCase.definition.id, {
    role: 'executor',
    stage: 'execute',
    status: 'succeeded',
    attempt: 2,
  });
  withUnknownWrite.addAttempt(writeCase.definition, {
    job: writeLater,
    outcome: 'blocked',
    summary: '写操作结果未知',
    number: 2,
  });
  const origWriteQuery = withUnknownWrite.client.query.bind(
    withUnknownWrite.client,
  );
  withUnknownWrite.client.query = async (sql, params = []) => {
    if (
      sql.includes('FROM action_intents a JOIN jobs j') &&
      sql.includes("a.outcome IN ('unknown','pending')")
    ) {
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }
    return origWriteQuery(sql, params);
  };
  await withUnknownWrite.coordinator.reconcileWorkerFailure(
    withUnknownWrite.client,
    withUnknownWrite.run,
  );
  assert.equal(withUnknownWrite.run.terminationReason, 'worker_failure');
  await withUnknownWrite.coordinator.finalize(
    withUnknownWrite.client,
    withUnknownWrite.run,
    'worker_failure',
    'completed',
  );
  assert.equal(withUnknownWrite.run.status, 'completed');
  assert.equal(withUnknownWrite.run.terminationReason, 'worker_failure');
  assert.equal(withUnknownWrite.run.completion, 'partial');

  // 2) Unretried case still carrying WORKER_INTERRUPTED verdict alongside passed sibling -> keeps completed / worker_failure / partial
  const unretried = sessionFixture({
    phase: 'finalize',
    status: 'running',
    terminationReason: 'worker_failure',
  });
  wireStatefulFinalize(unretried);
  unretried.state.jobs.delete(unretried.manager.id);
  unretried.addCase('passed');
  const interruptedCase = unretried.addCase('not_run');
  const jInt = unretried.addJob(interruptedCase.definition.id, {
    role: 'executor',
    stage: 'execute',
    status: 'interrupted',
    attempt: 1,
  });
  unretried.addAttempt(interruptedCase.definition, {
    job: jInt,
    outcome: null,
    number: 1,
  });
  const jRec = unretried.addJob(interruptedCase.definition.id, {
    role: 'executor',
    stage: 'recover',
    status: 'succeeded',
    attempt: 2,
  });
  const recVerdictAttempt = unretried.addAttempt(interruptedCase.definition, {
    job: jRec,
    outcome: 'inconclusive',
    summary: 'Prior Worker interrupted',
    number: 2,
  });
  recVerdictAttempt.verdict.reasonCode = 'WORKER_INTERRUPTED';
  unretried.addJob(null, {
    role: 'finalizer',
    stage: 'finalize',
    status: 'succeeded',
    attempt: 1,
  });
  await unretried.coordinator.finalize(
    unretried.client,
    unretried.run,
    'worker_failure',
    'completed',
  );
  assert.equal(unretried.run.status, 'completed');
  assert.equal(unretried.run.terminationReason, 'worker_failure');
  assert.equal(unretried.run.completion, 'partial');

  // 3) Explored session whose coordinator crashed on worker_failure preserves completed / worker_failure / partial with fallback summary
  const exploredCrash = sessionFixture({
    phase: 'plan',
    status: 'running',
    terminationReason: 'worker_failure',
  });
  wireStatefulFinalize(exploredCrash);
  const expOk = exploredCrash.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'succeeded',
    attempt: 1,
    result: { entryUrl: 'https://fixture.test/' },
  });
  exploredCrash.state.session.exploredUrls = [
    'https://fixture.test/',
    'https://fixture.test/users',
  ];
  exploredCrash.state.session.reviewedTaskIds = [expOk.id];
  exploredCrash.state.session.summary = '';
  const origExploredQuery = exploredCrash.client.query.bind(
    exploredCrash.client,
  );
  exploredCrash.client.query = async (sql, params = []) => {
    if (sql.includes('FROM page_snapshots')) {
      return {
        rows: [
          {
            task_id: expOk.id,
            display_url: 'https://fixture.test/',
            redacted: true,
            sign_in: false,
          },
          {
            task_id: expOk.id,
            display_url: 'https://fixture.test/users',
            redacted: true,
            sign_in: false,
          },
        ],
        rowCount: 2,
      };
    }
    return origExploredQuery(sql, params);
  };
  exploredCrash.manager.status = 'interrupted';
  await exploredCrash.agent.advance(exploredCrash.client, exploredCrash.run, [
    ...exploredCrash.state.jobs.values(),
  ]);
  assert.equal(exploredCrash.run.status, 'completed');
  assert.equal(exploredCrash.run.terminationReason, 'worker_failure');
  assert.equal(exploredCrash.run.completion, 'partial');
  assert.match(
    exploredCrash.state.session.summary,
    /运行因 worker_failure 提前收尾.*已探索页面 2 个/u,
  );
});

test('P7 + P10: deferTaskForModelOutage still defers under worker_failure; a later model_failure with progress ends completed / model_failure / partial', async () => {
  const f = sessionFixture({
    phase: 'plan',
    status: 'running',
    terminationReason: 'worker_failure',
  });
  wireStatefulFinalize(f);
  f.coordinator.authExecution.endTaskSignIn = async () => {};
  const profileId = f.run.effectiveConfig.models.coordinator.profileId;
  let requeued = false;
  const origQuery = f.client.query.bind(f.client);
  f.client.query = async (sql, params = []) => {
    if (sql.includes('SELECT profile_id,cooldown_until')) {
      return {
        rows: [
          {
            profile_id: profileId,
            cooldown_until: new Date(Date.now() + 30_000).toISOString(),
          },
        ],
        rowCount: 1,
      };
    }
    if (
      sql.includes('FROM action_intents') ||
      sql.startsWith('UPDATE action_intents') ||
      sql.startsWith('UPDATE steps')
    ) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM run_model_outage_waits')) {
      return {
        rows: [{ spent: false }],
        rowCount: 1,
      };
    }
    if (sql.includes('INSERT INTO run_model_outage_waits')) {
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE jobs SET status='queued'")) {
      requeued = true;
      return {
        rows: [{ available_at: new Date(Date.now() + 30_000).toISOString() }],
        rowCount: 1,
      };
    }
    if (sql.includes('UPDATE runs SET event_seq')) {
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO audit_log')) {
      return { rows: [], rowCount: 1 };
    }
    if (
      sql.includes('auth_otp_challenges') ||
      sql.includes('input_requests') ||
      sql.includes('auth_execution_sessions') ||
      sql.includes('auth_profile_run_locks') ||
      sql.includes('budget_reservations') ||
      sql.includes('UPDATE model_requests')
    ) {
      return { rows: [], rowCount: 0 };
    }
    return origQuery(sql, params);
  };

  const deferred = await deferTaskForModelOutage(
    f.coordinator,
    { projectId: f.run.projectId, workerId: 'w-p10' },
    {
      taskId: f.manager.id,
      fencingToken: 1,
      leaseToken: 'tok',
      contextVersion: 1,
    },
    { code: 'SERVICE_UNAVAILABLE', outcome: 'http_503' },
  );
  assert.equal(deferred, true);
  assert.equal(requeued, true);

  // Subsequent exhausted model_failure after partial progress preserves completed / model_failure / partial
  f.addCase('passed');
  f.state.session.summary = '';
  await f.coordinator.finalize(f.client, f.run, 'model_failure', 'completed');
  assert.equal(f.run.status, 'completed');
  assert.equal(f.run.terminationReason, 'model_failure');
  assert.equal(f.run.completion, 'partial');
});

test('P7 recovery rule for cases: recovered once nothing is pending and the final valid verdict is a real one (also an interrupted executor whose own attempt already held a verdict); a pending retry or a verdict written by a local recovery keeps worker_failure', async () => {
  const interruptedWithVerdict = ({ retryQueued = false } = {}) => {
    const f = sessionFixture({
      phase: 'execute',
      status: 'running',
      terminationReason: 'worker_failure',
    });
    wireStatefulFinalize(f);
    f.state.jobs.delete(f.manager.id);
    const c = f.addCase('not_run');
    const job = f.addJob(c.definition.id, {
      role: 'executor',
      stage: 'execute',
      status: 'interrupted',
      attempt: 1,
    });
    // The verdict was recorded before the lease was lost: tick queued no
    // local recovery for this attempt.
    f.addAttempt(c.definition, { job, outcome: 'passed', number: 1 });
    if (retryQueued)
      f.addJob(c.definition.id, {
        role: 'executor',
        stage: 'execute',
        status: 'queued',
        attempt: 2,
      });
    return f;
  };
  const own = interruptedWithVerdict();
  await own.coordinator.reconcileWorkerFailure(own.client, own.run);
  assert.equal(own.run.terminationReason, null);

  const retrying = interruptedWithVerdict({ retryQueued: true });
  await retrying.coordinator.reconcileWorkerFailure(
    retrying.client,
    retrying.run,
  );
  assert.equal(retrying.run.terminationReason, 'worker_failure');

  // A local recovery whose verdict carries another reason (an unknown action
  // outcome) is still no result for the case.
  const recoveredOnly = sessionFixture({
    phase: 'execute',
    status: 'running',
    terminationReason: 'worker_failure',
  });
  wireStatefulFinalize(recoveredOnly);
  recoveredOnly.state.jobs.delete(recoveredOnly.manager.id);
  const c = recoveredOnly.addCase('not_run');
  const crashed = recoveredOnly.addJob(c.definition.id, {
    role: 'executor',
    stage: 'execute',
    status: 'interrupted',
    attempt: 1,
  });
  recoveredOnly.addAttempt(c.definition, {
    job: crashed,
    outcome: null,
    number: 1,
  });
  const recover = recoveredOnly.addJob(c.definition.id, {
    role: 'executor',
    stage: 'recover',
    status: 'succeeded',
    attempt: 2,
  });
  const recovered = recoveredOnly.addAttempt(c.definition, {
    job: recover,
    outcome: 'blocked',
    summary: 'Prior Worker interrupted',
    number: 2,
  });
  recovered.verdict.reasonCode = 'ACTION_OUTCOME_UNKNOWN';
  await recoveredOnly.coordinator.reconcileWorkerFailure(
    recoveredOnly.client,
    recoveredOnly.run,
  );
  assert.equal(recoveredOnly.run.terminationReason, 'worker_failure');
});

test('P7 recovery check order: in-memory checks first, then the permanent unknown business write check ends it after two queries (jobs, business writes) before any verdict or session read', async () => {
  const f = sessionFixture({
    phase: 'execute',
    status: 'running',
    terminationReason: 'worker_failure',
  });
  wireStatefulFinalize(f);
  f.state.jobs.delete(f.manager.id);
  const c = f.addCase('not_run');
  const crashed = f.addJob(c.definition.id, {
    role: 'executor',
    stage: 'execute',
    status: 'interrupted',
    attempt: 1,
  });
  f.addAttempt(c.definition, { job: crashed, outcome: null, number: 1 });
  const retry = f.addJob(c.definition.id, {
    role: 'executor',
    stage: 'execute',
    status: 'succeeded',
    attempt: 3,
  });
  f.addAttempt(c.definition, { job: retry, outcome: 'passed', number: 3 });
  const exp = f.addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'interrupted',
    attempt: 1,
  });
  exp.unique_key = `${f.run.id}:explorer:explore:session:1:abc:v1:1`;
  const seen = [];
  const inner = f.client.query.bind(f.client);
  f.client.query = async (sql, params = []) => {
    seen.push(sql);
    if (
      sql.includes('FROM action_intents a JOIN jobs j') &&
      sql.includes("a.outcome IN ('unknown','pending')")
    )
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    return inner(sql, params);
  };
  await f.coordinator.reconcileWorkerFailure(f.client, f.run);
  assert.equal(f.run.terminationReason, 'worker_failure');
  assert.equal(seen.length, 2);
  assert.match(seen[0], /SELECT \* FROM jobs/);
  assert.match(seen[1], /FROM action_intents a JOIN jobs j/);

  // Without the unknown write the same run is recovered only after the
  // verdict and session reads, and the planner has not moved past the lost
  // exploration yet.
  seen.length = 0;
  f.client.query = async (sql, params = []) => {
    seen.push(sql);
    return inner(sql, params);
  };
  await f.coordinator.reconcileWorkerFailure(f.client, f.run);
  assert.equal(f.run.terminationReason, 'worker_failure');
  assert.deepEqual(
    seen.map((sql) =>
      sql.includes('SELECT * FROM jobs')
        ? 'jobs'
        : sql.includes('action_intents')
          ? 'writes'
          : sql.includes('AS source_stage')
            ? 'verdicts'
            : sql.includes('run_sessions')
              ? 'session'
              : sql,
    ),
    ['jobs', 'writes', 'verdicts', 'session'],
  );
});
