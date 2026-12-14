import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { hashPayload } from '@localqa/storage';
import { RuntimeClient } from '../dist/runtime.js';
import { SessionAgent, SESSION_ROUND_LIMIT } from '../dist/session-agent.js';
import { sessionFixture } from './fixtures/session.mjs';

function fixture(session) {
  const jobs = [];
  const dispatched = [];
  const run = {
    id: randomUUID(),
    projectId: randomUUID(),
    phase: 'execute',
    terminationReason: null,
    effectiveConfig: { actionPolicy: 'non_submitting', taskIntent: 'flow' },
  };
  const coordinator = {
    enqueueReproductions: async () => 0,
    change: async (_client, current, status, phase) => ({
      ...current,
      status,
      phase,
    }),
    enqueue: async (_client, _run, role, stage) =>
      dispatched.push({ role, stage }),
  };
  const agent = new SessionAgent(coordinator);
  session.caseIds ??= [];
  agent.read = async () => session;
  agent.write = async (_client, _run, next) => Object.assign(session, next);
  const client = { query: async () => ({ rows: [] }) };
  const child = (status) => ({
    id: randomUUID(),
    role: 'executor',
    status,
    result: { stage: 'execute' },
    document: { summary: 'execute' },
  });
  return { agent, client, run, jobs, dispatched, child };
}

test('an explicitly stopped planner drains late results without requesting more work', async () => {
  const state = fixture({
    round: 2,
    status: 'finalizing',
    planningStopped: true,
    reviewedTaskIds: [],
  });
  state.jobs.push(state.child('succeeded'), state.child('running'));
  await state.agent.advance(state.client, state.run, state.jobs);
  assert.deepEqual(state.dispatched, []);
  state.jobs[1].status = 'succeeded';
  await state.agent.advance(state.client, state.run, state.jobs);
  assert.deepEqual(state.dispatched, [
    { role: 'finalizer', stage: 'finalize' },
  ]);
});

test('completion during an active review remains available for the next review', async () => {
  const session = { round: 1, status: 'reviewing', reviewedTaskIds: [] };
  const state = fixture(session);
  state.jobs.push(state.child('succeeded'), {
    id: randomUUID(),
    role: 'coordinator',
    status: 'running',
    result: { stage: 'plan' },
  });
  await state.agent.advance(state.client, state.run, state.jobs);
  assert.deepEqual(session.reviewedTaskIds, []);
  state.jobs[1].status = 'succeeded';
  session.status = 'working';
  await state.agent.advance(state.client, state.run, state.jobs);
  assert.deepEqual(state.dispatched, [{ role: 'coordinator', stage: 'plan' }]);
  assert.deepEqual(session.reviewedTaskIds, [state.jobs[0].id]);
});

test('round limit stops dispatching and waits for running children before reporting', async () => {
  const state = fixture({
    round: SESSION_ROUND_LIMIT,
    status: 'working',
    coverageGaps: [],
  });
  state.jobs.push(state.child('running'));
  await state.agent.advance(state.client, state.run, state.jobs);
  assert.deepEqual(state.dispatched, []);
  state.jobs[0].status = 'succeeded';
  await state.agent.advance(state.client, state.run, state.jobs);
  assert.deepEqual(state.dispatched, [
    { role: 'finalizer', stage: 'finalize' },
  ]);
});

// Real stop, active-time accounting, tick and report transitions. The clock
// and persisted rows are fakes; no PostgreSQL, worker or provider is involved.
function stopFixture() {
  const fixture = sessionFixture({ completion: 'none' });
  const { client, coordinator, manager, run, state } = fixture;
  const currentTaskKey = (job) => {
    const context =
      /:v(\d+):\d+$/u.exec(job.unique_key ?? '')?.[1] ??
      String(run.contextVersion);
    const attempt = job.document?.attempt ?? job.attempt ?? 1;
    return (
      job.unique_key ??
      `${run.id}:${job.role}:${job.result?.stage ?? job.document?.summary}:v${context}:${attempt}`
    );
  };
  for (const job of state.jobs.values()) job.unique_key = currentTaskKey(job);
  delete coordinator.change;
  delete coordinator.pulse;
  delete coordinator.validateLease;
  coordinator.leases.recoverExpired = async () => {};
  coordinator.sessions.advance = async () =>
    assert.fail('dispatched after stop');
  coordinator.db.actor = (_actor, work) => work(client);
  const clock = { now: Date.now() };
  let afterFirstScan = () => {};
  let busyJobId;
  let staleStep;
  let jobScanDone = false;
  let runLockDone = false;
  const authRenewals = [];
  coordinator.authExecution.renewForHeartbeat = async (_scope, proof) => {
    const job = state.jobs.get(proof.taskId);
    if (job?.document.summary !== 'recover') authRenewals.push(proof.taskId);
  };
  const addJob = (...args) => {
    const job = fixture.addJob(...args);
    job.unique_key = currentTaskKey(job);
    return job;
  };
  const scope = { projectId: run.projectId, workerId: manager.worker_id };
  const proof = (job) => ({
    taskId: job.id,
    leaseToken: 'test-lease',
    fencingToken: Number(job.fencing_token),
    contextVersion: run.contextVersion,
  });
  const rows = (value = []) => ({ rows: value, rowCount: value.length });
  const query = client.query.bind(client);
  let sample;
  state.controlRetryAudits = [];
  client.query = async (sql, params = []) => {
    if (sql.includes('SELECT r.id FROM runs r')) {
      assert.match(sql, /r\.status NOT IN .*OR EXISTS/);
      jobScanDone = runLockDone = false;
      return rows(
        ['completed', 'cancelled', 'failed'].includes(run.status) && !staleStep
          ? []
          : [{ id: run.id }],
      );
    }
    if (sql.includes('SELECT id FROM runs') && sql.endsWith('SKIP LOCKED')) {
      assert.equal(jobScanDone, true, 'lock jobs before the run');
      runLockDone = true;
      return rows([{ id: run.id }]);
    }
    if (
      sql.startsWith('UPDATE steps s') &&
      sql.includes("a.outcome='unknown'")
    ) {
      assert.ok(
        jobScanDone && runLockDone,
        'lock jobs and run before repairing steps',
      );
      if (!staleStep) return rows();
      const document = { ...staleStep, ...params[2] };
      staleStep = undefined;
      return rows([{ document }]);
    }
    if (
      sql.includes('SELECT j.* FROM jobs j JOIN task_leases') ||
      sql.includes(
        'SELECT j.*,r.context_version,r.status run_status FROM jobs j',
      )
    ) {
      const job = state.jobs.get(
        sql.includes('j.id=$1') ? params[0] : params[1],
      );
      return rows(
        job?.status === 'running' || job?.status === 'succeeded'
          ? [{ ...job }]
          : [],
      );
    }
    if (sql.includes('AS lease_active')) {
      const job = state.jobs.get(params[1]);
      return rows(
        job?.status === 'running'
          ? [{ ...job, lease_active: job.lease_until > new Date(clock.now) }]
          : [],
      );
    }
    if (
      sql.includes('SELECT context_version,status,termination_reason FROM runs')
    )
      return rows([
        {
          context_version: run.contextVersion,
          status: run.status,
          termination_reason: run.terminationReason,
        },
      ]);
    if (sql.includes('AS active') && sql.includes('JOIN task_leases')) {
      const job = state.jobs.get(
        params[sql.includes('j.project_id=$1') ? 1 : 0],
      );
      return rows([
        {
          active: job.lease_until > new Date(clock.now),
          now: new Date(clock.now),
        },
      ]);
    }
    if (sql.startsWith('UPDATE jobs SET lease_until=')) {
      const job = state.jobs.get(params[0]);
      job.lease_until = new Date(clock.now + 1000 * params[1]);
      return rows([{ lease_until: job.lease_until }]);
    }
    if (sql.includes('AS recovery_open')) {
      assert.match(sql, /e\.payload->>'updatedAt'.*interval '45 seconds'/);
      assert.match(sql, /ORDER BY e\.seq LIMIT 1/);
      const stop = state.events.find(
        (event) =>
          event.type === 'run.updated' &&
          event.payload.status === 'running' &&
          ['input_timeout', 'model_failure', 'setup_failure'].includes(
            event.payload.terminationReason,
          ),
      );
      return rows([
        {
          recovery_open: stop
            ? clock.now < Date.parse(stop.payload.updatedAt) + 45000
            : null,
        },
      ]);
    }
    if (sql.startsWith('SELECT EXISTS (SELECT 1 FROM input_requests i')) {
      assert.match(
        sql,
        /i\.document->>'status'='pending'.*timestamptz <= clock_timestamp\(\)/s,
      );
      return rows([
        {
          expired: state.inputs.some(
            (i) =>
              i.status === 'pending' && Date.parse(i.expiresAt) <= clock.now,
          ),
        },
      ]);
    }
    if (sql.includes('SELECT count(*)::int AS n FROM jobs')) {
      assert.match(sql, /split_part\(unique_key/);
      assert.doesNotMatch(sql, /jobs\.context_version/u);
      const [projectId, runId, role, stage, contextVersion, sessionRound] =
        params;
      assert.equal(projectId, run.projectId);
      assert.equal(runId, run.id);
      const n = [...state.jobs.values()].filter(
        (job) =>
          job.role === role &&
          job.result.stage === stage &&
          /:v(\d+):\d+$/u.exec(job.unique_key ?? '')?.[1] ===
            String(contextVersion) &&
          (sessionRound === null ||
            String(job.result.sessionRound) === sessionRound),
      ).length;
      return rows([{ n }]);
    }
    if (sql.includes("'control.retry.scheduled'")) {
      state.controlRetryAudits.push({
        action: 'control.retry.scheduled',
        summary: structuredClone(params[2]),
      });
      return rows();
    }
    if (sql.includes("'control.retry.exhausted'")) {
      state.controlRetryAudits.push({
        action: 'control.retry.exhausted',
        summary: structuredClone(params[2]),
      });
      return rows();
    }
    if (sql.includes('SET available_at=')) {
      assert.match(sql, /clock_timestamp\(\) \+ make_interval/);
      const job = state.jobs.get(params[1]);
      job.available_at = clock.now + 1000 * params[2];
      return rows();
    }
    if (sql.startsWith('UPDATE runs SET status=')) {
      const [, , status, phase, terminationReason, completion] = params;
      Object.assign(run, {
        status,
        phase,
        terminationReason,
        completion,
        updatedAt: new Date(clock.now).toISOString(),
      });
      run.version++;
      return rows();
    }
    if (sql.includes('SELECT rb.active_sample'))
      return rows([
        {
          active_sample: sample ?? null,
          milliseconds: clock.now,
          active: [...state.jobs.values()].some((j) => j.status === 'running'),
        },
      ]);
    if (sql.includes("action='active.sample'"))
      return rows(sample ? [{ redacted_summary: sample }] : []);
    if (sql === 'SELECT clock_timestamp() AS now')
      return rows([{ now: new Date(clock.now) }]);
    if (sql.includes("'{activeSeconds}'")) {
      run.budgetUsed.activeSeconds += params[2];
      sample = params[3];
      return rows();
    }
    if (sql.startsWith('UPDATE run_budgets SET active_sample=$3')) {
      sample = params[2];
      return rows();
    }
    if (sql.startsWith('UPDATE jobs SET status=$2, lease_until=NULL')) {
      state.jobs.get(params[0]).status = params[1];
      return rows();
    }
    if (sql.startsWith('SELECT * FROM jobs WHERE')) {
      const snapshot = structuredClone([...state.jobs.values()]);
      if (!sql.endsWith('SKIP LOCKED')) return rows(snapshot);
      if (!jobScanDone) {
        jobScanDone = true;
        afterFirstScan();
      }
      return rows(snapshot.filter((job) => job.id !== busyJobId));
    }
    if (sql.includes('id <> ALL($3::uuid[])'))
      return rows(
        [...state.jobs.keys()].filter((id) => !params[2].includes(id)),
      );
    if (sql.includes('FROM input_requests') && sql.includes("='pending'"))
      return rows(
        state.inputs
          .filter((i) => i.status === 'pending')
          .map((i) => ({
            document: i,
            expired: Date.parse(i.expiresAt) <= clock.now,
          })),
      );
    if (sql.startsWith('UPDATE input_requests SET document=$2')) {
      Object.assign(
        state.inputs.find((i) => i.id === params[0]),
        params[1],
      );
      return rows();
    }
    if (
      sql.startsWith('UPDATE input_requests SET') &&
      sql.includes('RETURNING document')
    ) {
      const pending = state.inputs.filter((i) => i.status === 'pending');
      for (const i of pending)
        Object.assign(i, { status: 'expired', version: i.version + 1 });
      return rows(pending.map((document) => ({ document })));
    }
    if (
      sql.includes(
        'JOIN verdicts v ON v.project_id=a.project_id AND v.case_id=a.case_id AND v.attempt_id=a.id',
      )
    )
      return rows(
        state.attempts.filter((a) => a.jobId === params[2] && a.verdict),
      );
    if (sql.includes('LEFT JOIN LATERAL'))
      return rows(
        [...state.cases.keys()].map((id) => ({
          started: state.attempts.some((a) => a.caseId === id),
        })),
      );
    if (sql.includes('SELECT document FROM run_cases WHERE id=$1'))
      return rows([{ document: state.cases.get(params[0]) }]);
    if (
      sql.includes(
        'SELECT * FROM case_attempts WHERE project_id=$1 AND run_id=$2 AND case_id=$3 AND task_id=$4',
      )
    )
      return rows(
        state.attempts.filter(
          (a) => a.jobId === params[3] && a.caseId === params[2],
        ),
      );
    if (sql.includes('SELECT id FROM artifacts') && sql.includes('task_id=$3'))
      return rows();
    if (sql.includes('INSERT INTO verdicts')) {
      state.attempts.find((a) => a.id === params[3]).verdict = params[4];
      return rows();
    }
    if (sql.startsWith('UPDATE jobs SET status=$2,result_hash=')) {
      const job = state.jobs.get(params[0]);
      Object.assign(job, {
        status: params[1],
        result_hash: params[2],
        result: params[3],
      });
      return rows([job]);
    }
    if (sql.startsWith("UPDATE jobs SET status='succeeded'")) {
      const job = state.jobs.get(params[0]);
      Object.assign(job, { status: 'succeeded', result_hash: params[2] });
      return rows();
    }
    if (sql.startsWith('SELECT 1 FROM action_intents')) return rows();
    if (sql.startsWith('SELECT id FROM auth_execution_sessions')) return rows();
    if (
      /^(UPDATE (auth_|action_intents|case_attempts|model_requests|steps|budget_reservations|input_requests i)|SELECT s\.\* FROM steps|SELECT \* FROM budget_reservations)/.test(
        sql,
      )
    )
      return rows();
    return query(sql, params);
  };
  return {
    ...fixture,
    addJob,
    clock,
    scope,
    proof,
    setBusyJob: (job) => {
      busyJobId = job?.id;
    },
    runtime: new RuntimeClient(coordinator, scope, {}, {}),
    authRenewals,
    setStaleStep: (step) => {
      staleStep = step;
    },
    setAfterFirstScan: (fn) => {
      afterFirstScan = fn;
    },
  };
}

function pendingInput(run, expiresAt, kind = 'one_time_code') {
  return {
    id: randomUUID(),
    runId: run.id,
    kind,
    status: 'pending',
    prompt: '请补充信息',
    version: 1,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}
const providerTimeout = { code: 'MODEL_TIMEOUT' };

test('a transient planner failure is durably rescheduled with its reason and backoff', async () => {
  const { coordinator, manager, run, state, clock, scope, proof } =
    stopFixture();
  await coordinator.stopTask(scope, proof(manager), 'model_failure', {
    code: 'SERVICE_UNAVAILABLE',
  });
  const [retry] = state.enqueued;
  assert.equal(run.terminationReason, null);
  assert.equal(manager.status, 'interrupted');
  assert.equal(retry.role, 'coordinator');
  assert.equal(retry.document.attempt, 2);
  assert.equal(retry.available_at, clock.now + 20000);
  assert.deepEqual(retry.result.controlRetry, {
    failedTaskId: manager.id,
    failedAttempt: 1,
    retryAttempt: 2,
    maxAttempts: 4,
    reasonCode: 'SERVICE_UNAVAILABLE',
    delaySeconds: 20,
  });
  assert.deepEqual(state.controlRetryAudits, [
    {
      action: 'control.retry.scheduled',
      summary: {
        taskId: manager.id,
        retryTaskId: retry.id,
        role: 'coordinator',
        stage: 'plan',
        contextVersion: run.contextVersion,
        failedAttempt: 1,
        retryAttempt: 2,
        maxAttempts: 4,
        reasonCode: 'SERVICE_UNAVAILABLE',
        delaySeconds: 20,
      },
    },
  ]);
});

test('an HTTP 429 model rate-limit failure also uses the control retry path', async () => {
  const { coordinator, manager, state, clock, scope, proof } = stopFixture();
  await coordinator.stopTask(scope, proof(manager), 'model_failure', {
    code: 'RATE_LIMITED',
  });
  const [retry] = state.enqueued;
  assert.equal(retry.document.attempt, 2);
  assert.equal(retry.available_at, clock.now + 20000);
  assert.equal(retry.result.controlRetry.reasonCode, 'RATE_LIMITED');
  assert.equal(state.controlRetryAudits[0].summary.reasonCode, 'RATE_LIMITED');
});

test('the current-context planner success after a retry continues instead of failing the session', async () => {
  const session = {
    round: 1,
    status: 'planning',
    planningStopped: false,
    reviewedTaskIds: [],
    coverageGaps: [],
    caseIds: [],
  };
  const state = fixture(session);
  state.run.contextVersion = 2;
  const failed = {
    id: randomUUID(),
    role: 'coordinator',
    status: 'interrupted',
    unique_key: `${state.run.id}:coordinator:session:1:v1:9`,
    document: { attempt: 9, summary: 'plan' },
    result: { stage: 'plan', sessionRound: 1 },
  };
  const succeeded = {
    id: randomUUID(),
    role: 'coordinator',
    status: 'succeeded',
    unique_key: `${state.run.id}:coordinator:session:1:v2:1`,
    document: { attempt: 1, summary: 'plan' },
    result: { stage: 'plan', sessionRound: 1 },
  };
  state.jobs.push(failed, succeeded);
  const finalized = [];
  state.agent.coordinator.finalize = async (_client, _run, reason) =>
    finalized.push(reason);
  await state.agent.advance(state.client, state.run, state.jobs);
  assert.deepEqual(finalized, []);
  assert.deepEqual(state.dispatched, [
    { role: 'finalizer', stage: 'finalize' },
  ]);
});

test('three bounded planner retries exhaust on the fourth transient failure', async () => {
  const { coordinator, manager, run, state, clock, scope, proof } =
    stopFixture();
  let current = manager;
  const delays = [20000, 60000, 180000];
  for (let attempt = 1; attempt <= 4; attempt++) {
    current.status = 'running';
    coordinator.validateLease = async () => ({ job: current, run });
    await coordinator.stopTask(scope, proof(current), 'model_failure', {
      code: 'MODEL_TIMEOUT',
    });
    if (attempt <= 3) {
      const retry = state.enqueued[attempt - 1];
      assert.equal(run.terminationReason, null);
      assert.equal(retry.document.attempt, attempt + 1);
      assert.equal(retry.available_at, clock.now + delays[attempt - 1]);
      current = retry;
    }
  }
  assert.equal(state.enqueued.length, 3);
  assert.equal(run.terminationReason, 'model_failure');
  assert.deepEqual(
    state.controlRetryAudits.map(({ action, summary }) => [
      action,
      summary.failedAttempt,
      summary.retryAttempt ?? null,
      summary.reasonCode,
    ]),
    [
      ['control.retry.scheduled', 1, 2, 'MODEL_TIMEOUT'],
      ['control.retry.scheduled', 2, 3, 'MODEL_TIMEOUT'],
      ['control.retry.scheduled', 3, 4, 'MODEL_TIMEOUT'],
      ['control.retry.exhausted', 4, null, 'MODEL_TIMEOUT'],
    ],
  );
});

test('partial model output does not schedule another planning attempt', async () => {
  for (const code of ['MODEL_TIMEOUT', 'SERVICE_UNAVAILABLE', 'RATE_LIMITED']) {
    const { coordinator, manager, run, state, scope, proof } = stopFixture();
    await coordinator.stopTask(scope, proof(manager), 'model_failure', {
      code,
      outcome: 'partial_output',
    });
    assert.deepEqual(state.enqueued, [], code);
    assert.deepEqual(state.controlRetryAudits, [], code);
    assert.equal(run.terminationReason, 'model_failure', code);
  }
});

test('deterministic model failures and cancellation do not schedule control retries', async () => {
  for (const code of [
    'MODEL_CONTEXT_EXCEEDED',
    'MODEL_NOT_CONFIGURED',
    'MODEL_BILLING_REQUIRED',
    'MODEL_FAILURE',
    'VALIDATION_ERROR',
  ]) {
    const { coordinator, manager, run, state, scope, proof } = stopFixture();
    await coordinator.stopTask(scope, proof(manager), 'model_failure', {
      code,
    });
    assert.deepEqual(state.enqueued, [], code);
    assert.equal(run.terminationReason, 'model_failure', code);
  }
  const cancelled = stopFixture();
  cancelled.run.status = 'cancelling';
  cancelled.coordinator.validateLease = async () => ({
    job: cancelled.manager,
    run: cancelled.run,
  });
  await cancelled.coordinator.stopTask(
    cancelled.scope,
    cancelled.proof(cancelled.manager),
    'model_failure',
    providerTimeout,
  );
  assert.deepEqual(cancelled.state.enqueued, []);

  const budgetLimited = stopFixture();
  await budgetLimited.coordinator.stopTask(
    budgetLimited.scope,
    budgetLimited.proof(budgetLimited.manager),
    'budget_limit',
    { code: 'BUDGET_EXCEEDED' },
  );
  assert.deepEqual(budgetLimited.state.enqueued, []);
  assert.equal(budgetLimited.run.terminationReason, 'budget_limit');
});

test('a finalizer provider failure also retries and the latest successful finalizer wins', async () => {
  const state = stopFixture();
  state.run.phase = 'finalize';
  const first = state.addJob(null, {
    role: 'finalizer',
    stage: 'finalize',
    status: 'running',
  });
  first.unique_key = `${state.run.id}:finalizer:session-report:v${state.run.contextVersion}:1`;
  state.coordinator.validateLease = async () => ({
    job: first,
    run: state.run,
  });
  await state.coordinator.stopTask(
    state.scope,
    state.proof(first),
    'model_failure',
    providerTimeout,
  );
  const [retry] = state.state.enqueued;
  assert.equal(retry.role, 'finalizer');
  assert.equal(retry.document.attempt, 2);
  assert.equal(retry.result.stage, 'finalize');
  assert.equal(retry.available_at, state.clock.now + 20000);
  assert.equal(state.run.terminationReason, null);

  const session = {
    round: 1,
    status: 'finalizing',
    planningStopped: true,
    reviewedTaskIds: [],
    coverageGaps: [],
    caseIds: [],
  };
  const advanced = fixture(session);
  advanced.run.phase = 'finalize';
  advanced.run.contextVersion = 2;
  const staleFinalizer = {
    id: randomUUID(),
    role: 'finalizer',
    status: 'interrupted',
    unique_key: `${advanced.run.id}:finalizer:session-report:v1:99`,
    document: { attempt: 99, summary: 'finalize' },
    result: { stage: 'finalize' },
  };
  const stalePendingFinalizer = {
    id: randomUUID(),
    role: 'finalizer',
    status: 'queued',
    unique_key: `${advanced.run.id}:finalizer:session-report:v1:100`,
    document: { attempt: 100, summary: 'finalize' },
    result: { stage: 'finalize' },
  };
  const currentFinalizer = {
    id: randomUUID(),
    role: 'finalizer',
    status: 'succeeded',
    unique_key: `${advanced.run.id}:finalizer:session-report:v2:1`,
    document: { attempt: 1, summary: 'finalize' },
    result: { stage: 'finalize' },
  };
  advanced.jobs.push(staleFinalizer, stalePendingFinalizer, currentFinalizer);
  const completions = [];
  advanced.agent.coordinator.finalize = async (_client, _run, reason, status) =>
    completions.push({ reason, status });
  await advanced.agent.advance(advanced.client, advanced.run, advanced.jobs);
  assert.deepEqual(completions, [{ reason: 'normal', status: 'completed' }]);
});

test('input expiry cancels a planner in backoff and reports without waiting for its due time', async () => {
  const { coordinator, manager, run, state, clock, scope, proof, addJob } =
    stopFixture();
  const input = pendingInput(run, clock.now - 1000, 'clarification');
  const clarification = pendingInput(run, clock.now + 60000, 'clarification');
  state.inputs.push(input, clarification);
  const waiting = addJob(null, {
    stage: 'auth',
    status: 'waiting',
    result: { inputId: input.id },
  });
  const running = addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'running',
  });
  const finalizer = addJob(null, {
    role: 'finalizer',
    stage: 'finalize',
    status: 'queued',
  });
  await coordinator.stopTask(
    scope,
    proof(manager),
    'model_failure',
    providerTimeout,
  );
  const [retry] = state.enqueued;
  assert.equal(retry.status, 'queued');
  assert.equal(retry.available_at, clock.now + 20000);
  assert.equal(run.terminationReason, null);

  await coordinator.tick(run.projectId);
  assert.equal(waiting.status, 'interrupted');
  assert.deepEqual(
    [input, clarification].map((i) => [i.status, i.version]),
    [
      ['expired', 2],
      ['expired', 2],
    ],
  );
  assert.deepEqual(
    state.events
      .filter((e) => e.type === 'input.resolved')
      .map((e) => e.payload.id),
    [input.id, clarification.id],
  );
  for (const job of [retry, running, finalizer])
    assert.equal(job.status, 'cancelled');
  assert.equal(run.terminationReason, 'input_timeout');
  assert.equal(run.status, 'completed');
  assert.equal(state.session.status, 'complete');
  assert.equal(
    state.events.filter((event) => event.type === 'report.ready').length,
    1,
  );
});

test('the timeout sweep sees a retry inserted after its first job scan without waiting on its lock', async () => {
  const fixture = stopFixture();
  const {
    coordinator,
    manager,
    run,
    state,
    clock,
    addJob,
    client,
    scope,
    proof,
  } = fixture;
  const holder = addJob(null, {
    role: 'explorer',
    stage: 'explore',
    status: 'running',
  });
  manager.status = 'interrupted';
  const input = pendingInput(run, clock.now - 1000, 'clarification');
  state.inputs.push(input);
  let retry;
  fixture.setAfterFirstScan(() => {
    if (retry) return;
    retry = addJob(null, {
      role: 'coordinator',
      stage: 'plan',
      status: 'queued',
      attempt: 2,
    });
    fixture.setBusyJob(retry);
  });
  await coordinator.tick(run.projectId);
  assert.equal(retry.status, 'queued');
  assert.equal(input.status, 'pending', 'no partially published timeout');
  assert.equal(run.terminationReason, null);
  assert.equal(state.events.length, 0, 'the skipped run performed no writes');
  for (const kind of ['model', 'action'])
    await assert.rejects(
      coordinator.reserve(client, scope, proof(holder), kind, {}),
      { code: 'LEASE_EXPIRED' },
    );
  // A previously issued private permit still needs a new execution receipt.
  coordinator.authActions.beginAuthExecution = async () =>
    assert.fail('started private action after expiry');
  coordinator.authImportService.begin = async () =>
    assert.fail('started private state import after expiry');
  for (const begin of ['beginAuthExecution', 'beginAuthImport'])
    await assert.rejects(
      coordinator[begin](scope, proof(holder), randomUUID(), randomUUID()),
      { code: 'LEASE_EXPIRED' },
    );
  fixture.setBusyJob(null);
  await coordinator.tick(run.projectId);
  assert.equal(retry.status, 'cancelled');
  assert.equal(run.terminationReason, 'input_timeout');
  assert.equal(run.status, 'completed');
});

test('the generic tick expires a private OTP task without setting run input_timeout or cancelling siblings', async () => {
  const fixture = stopFixture();
  const { client, coordinator, run, state, clock, manager } = fixture;
  const otp = pendingInput(run, clock.now - 1000);
  state.inputs.push(otp);
  const authTask = fixture.addJob(null, {
    role: 'executor',
    stage: 'execute',
    status: 'running',
  });
  const sibling = fixture.addJob(null, {
    role: 'executor',
    stage: 'execute',
    status: 'running',
  });
  const challenge = {
    status: 'pending',
    ciphertext: Buffer.from('encrypted-code'),
    nonce: Buffer.from('nonce'),
    auth_tag: Buffer.from('tag'),
    key_version: 1,
  };
  coordinator.leases.recoverExpired = async () => {};
  coordinator.sessions.advance = async () => true;
  const query = client.query.bind(client);
  client.query = async (sql, params = []) => {
    if (
      sql.startsWith('UPDATE model_requests') ||
      sql.startsWith('UPDATE auth_profile_run_locks') ||
      sql.startsWith('UPDATE budget_reservations')
    )
      return { rows: [], rowCount: 0 };
    if (sql.startsWith("UPDATE auth_otp_challenges SET status='expired'")) {
      challenge.status = 'expired';
      challenge.ciphertext = null;
      challenge.nonce = null;
      challenge.auth_tag = null;
      challenge.key_version = null;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('UPDATE input_requests SET document=$4')) {
      Object.assign(otp, params[3]);
      return { rows: [], rowCount: 1 };
    }
    return query(sql, params);
  };

  await coordinator.tick(run.projectId);

  assert.equal(otp.status, 'expired');
  assert.equal(challenge.status, 'expired');
  assert.equal(challenge.ciphertext, null);
  assert.equal(run.terminationReason, null);
  assert.equal(authTask.status, 'running');
  assert.equal(sibling.status, 'running');
  assert.equal(
    state.events.filter((event) => event.type === 'input.resolved').length,
    1,
  );
  assert.equal(manager.status, 'running');
});

test('tick repairs unknown steps after locking jobs and the run, even for a terminal run', async () => {
  const fixture = stopFixture();
  const { coordinator, run, state, manager, clock } = fixture;
  run.status = 'completed';
  manager.status = 'interrupted';
  fixture.setStaleStep({
    id: randomUUID(),
    runId: run.id,
    taskId: manager.id,
    caseId: null,
    seq: 1,
    toolName: 'observe',
    status: 'running',
    summary: 'in flight',
    targetDescription: '',
    evidenceRefs: [],
    createdAt: new Date(clock.now).toISOString(),
    finishedAt: null,
  });
  await coordinator.tick(run.projectId);
  await coordinator.tick(run.projectId);
  assert.deepEqual(
    state.events.map((e) => [e.type, e.payload.status]),
    [['step.recorded', 'unknown']],
  );
});

test('late stops cannot replace an established input timeout or model failure', async () => {
  for (const [first, reason] of [
    ['input_timeout', 'model_failure'],
    ['model_failure', 'budget_limit'],
  ]) {
    const { coordinator, manager, run, state, scope, proof } = stopFixture();
    run.terminationReason = first;
    run.budgetUsed.activeSeconds = run.effectiveConfig.budget.maxActiveSeconds;
    await coordinator.stopTask(scope, proof(manager), reason, providerTimeout);
    assert.equal(manager.status, 'interrupted');
    assert.equal(run.terminationReason, first);
    assert.deepEqual(state.enqueued, []);
  }
});

for (const scenario of [
  'queued recovery',
  'new recovery',
  'one second remaining',
  'already leased recovery',
]) {
  test(`last planner failure with ${scenario} settles the run at the active-time boundary`, async () => {
    const {
      coordinator,
      manager,
      run,
      state,
      client,
      clock,
      scope,
      proof,
      addJob,
      addCase,
      addAttempt,
    } = stopFixture();
    const { definition } = addCase('not_run');
    const interrupted = addJob(definition.id, { status: 'interrupted' });
    addAttempt(definition, { job: interrupted, outcome: null });
    const alreadyRunning = scenario === 'already leased recovery';
    const recover =
      scenario === 'queued recovery' || alreadyRunning
        ? addJob(definition.id, {
            stage: 'recover',
            status: alreadyRunning ? 'running' : 'queued',
            attempt: 2,
          })
        : null;
    for (let attempt = 1; attempt < 4; attempt++) {
      addJob(null, {
        role: 'coordinator',
        stage: 'plan',
        status: 'interrupted',
        attempt,
        result: { sessionRound: 1 },
      });
    }
    manager.attempt = manager.document.attempt = 4;
    const limit = run.effectiveConfig.budget.maxActiveSeconds;
    const reachesLimit = scenario !== 'one second remaining';
    run.budgetUsed.activeSeconds = limit - (reachesLimit ? 1 : 2);
    await coordinator.pulse(client, run.projectId, run.id);
    clock.now += 1000;
    await coordinator.stopTask(
      scope,
      proof(manager),
      'model_failure',
      providerTimeout,
    );
    assert.equal(
      run.budgetUsed.activeSeconds,
      reachesLimit ? limit : limit - 1,
    );
    assert.equal(run.terminationReason, 'model_failure');
    assert.equal(state.enqueued.length, 0, 'no fifth planner attempt');

    await coordinator.tick(run.projectId);
    if (alreadyRunning) {
      assert.equal(recover.status, 'running');
      assert.equal(run.status, 'running');
      assert.ok(!state.events.some((e) => e.type === 'report.ready'));
      clock.now += 45000;
      await coordinator.tick(run.projectId);
    }
    if (reachesLimit) {
      if (recover) assert.equal(recover.status, 'cancelled');
      assert.equal(
        state.enqueued.length,
        0,
        'do not create an unclaimable recovery',
      );
      assert.equal(run.status, 'completed');
      assert.equal(run.completion, 'partial');
      assert.equal(run.terminationReason, 'model_failure');
      assert.equal(
        state.events.filter((event) => event.type === 'report.ready').length,
        1,
      );
    } else {
      assert.equal(state.enqueued.length, 1);
      assert.equal(state.enqueued[0].result.stage, 'recover');
      assert.equal(run.status, 'running');
    }
  });
}

test('live local recovery can finish before the same fixed cutoff used by heartbeat and tick', async () => {
  for (const elapsed of [44999, 45000]) {
    const {
      coordinator,
      runtime,
      client,
      manager,
      run,
      state,
      clock,
      scope,
      proof,
      addJob,
      addCase,
      addAttempt,
      authRenewals,
    } = stopFixture();
    const { definition } = addCase('not_run');
    const recover = addJob(definition.id, {
      stage: 'recover',
      status: 'running',
    });
    const attempt = addAttempt(definition, { job: recover, outcome: null });
    recover.lease_until = new Date(clock.now + 45000);
    // The stop is committed after the recovery was leased and active time is
    // already at the cap. Recovery must not need another model or browser.
    run.budgetUsed.activeSeconds = run.effectiveConfig.budget.maxActiveSeconds;
    await coordinator.stopTask(scope, proof(manager), 'model_failure');

    clock.now += 40000;
    assert.equal(
      (await runtime.heartbeat(proof(recover))).cancelRequested,
      false,
    );
    // A later conversation update publishes another run.updated, but cannot
    // move the first stop event or its cutoff.
    await coordinator.change(client, run, 'running');
    const renewedLeaseUntil = recover.lease_until;
    clock.now += elapsed - 40000;
    const inWindow = elapsed < 45000;
    assert.equal(
      (await runtime.heartbeat(proof(recover))).cancelRequested,
      !inWindow,
    );
    assert.deepEqual(authRenewals, []);
    if (!inWindow) assert.equal(recover.lease_until, renewedLeaseUntil);
    const finish = () =>
      runtime.finish(
        proof(recover),
        { stage: 'recover', replayed: false },
        definition.criteria.map(({ id }) => ({
          criterionId: id,
          result: 'not_evaluated',
          reason: 'MODEL_FAILURE',
          evidenceRefs: [],
        })),
        'MODEL_FAILURE',
      );
    if (inWindow) {
      await finish();
      assert.equal(recover.status, 'succeeded');
      assert.equal(attempt.verdict.reasonCode, 'MODEL_FAILURE');
    } else {
      await assert.rejects(finish(), { code: 'LEASE_EXPIRED' });
      assert.equal(attempt.verdict, null);
    }
    await coordinator.tick(run.projectId);
    await coordinator.tick(run.projectId);
    assert.equal(recover.status, inWindow ? 'succeeded' : 'cancelled');
    assert.equal(run.status, 'completed');
    assert.equal(run.terminationReason, 'model_failure');
    for (const type of ['report.ready', 'run.finished'])
      assert.equal(state.events.filter((e) => e.type === type).length, 1);
  }
});

test('a stopped run without a recovery slot reports at the deadline without using its active budget', async () => {
  const {
    coordinator,
    manager,
    run,
    state,
    clock,
    scope,
    proof,
    addJob,
    addCase,
  } = stopFixture();
  const { definition } = addCase('not_run');
  addJob(definition.id, { status: 'interrupted' });
  await coordinator.stopTask(scope, proof(manager), 'model_failure');
  await coordinator.tick(run.projectId);
  const [recover] = state.enqueued;
  assert.equal(recover.result.stage, 'recover');
  assert.equal(recover.status, 'queued');
  clock.now += 44999;
  await coordinator.tick(run.projectId);
  assert.equal(recover.status, 'queued');
  assert.equal(run.status, 'running');
  clock.now++;
  await coordinator.tick(run.projectId);
  assert.equal(recover.status, 'cancelled');
  assert.equal(run.budgetUsed.activeSeconds, 0);
  assert.equal(run.status, 'failed');
  assert.equal(state.enqueued.length, 1);
  assert.equal(state.events.filter((e) => e.type === 'report.ready').length, 1);
});

test('legacy completion cannot spawn another recovery by overwriting its result stage', async () => {
  const {
    coordinator,
    manager,
    run,
    state,
    clock,
    scope,
    proof,
    addJob,
    addCase,
    addAttempt,
  } = stopFixture();
  const { definition } = addCase('not_run');
  const interrupted = addJob(definition.id, { status: 'interrupted' });
  addAttempt(definition, { job: interrupted, outcome: null });
  await coordinator.stopTask(scope, proof(manager), 'model_failure');
  await coordinator.tick(run.projectId);
  const [recover] = state.enqueued;
  recover.status = 'running';
  recover.worker_id = scope.workerId;
  recover.lease_until = new Date(clock.now + 10000);
  const result = { stage: 'execute' }; // Worker JSON, not the server-owned stage.
  await coordinator.leases.complete(scope, proof(recover), {
    fencingToken: proof(recover).fencingToken,
    status: 'interrupted',
    result,
    resultHash: hashPayload(result),
  });
  assert.equal(recover.result.stage, 'execute');
  run.contextVersion++; // The enqueue key changes; the source recovery must still be unique.
  await coordinator.tick(run.projectId);
  assert.equal(state.enqueued.length, 1);
  assert.equal(run.status, 'completed');
  assert.equal(state.events.filter((e) => e.type === 'report.ready').length, 1);
});
