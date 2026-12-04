import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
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
  delete coordinator.change;
  delete coordinator.pulse;
  delete coordinator.validateLease;
  coordinator.leases.recoverExpired = async () => {};
  coordinator.sessions.advance = async () =>
    assert.fail('dispatched after stop');
  const clock = { now: Date.now() };
  let beforeQueueRefresh = () => {};
  let busyJobId;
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
  client.query = async (sql, params = []) => {
    if (sql.includes('SELECT j.* FROM jobs j JOIN task_leases')) {
      const job = state.jobs.get(params[1]);
      return rows(job?.status === 'running' ? [{ ...job }] : []);
    }
    if (sql.includes('SELECT count(*)::int AS n FROM jobs')) {
      const n = [...state.jobs.values()].filter(
        (j) =>
          j.role === 'coordinator' &&
          j.result.stage === 'plan' &&
          String(j.result.sessionRound) === params[2],
      ).length;
      return rows([{ n }]);
    }
    if (sql.includes('SET available_at=')) {
      assert.match(sql, /clock_timestamp\(\) \+ make_interval/);
      state.jobs.get(params[1]).available_at = clock.now + 1000 * params[2];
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
    if (sql.includes("action='active.sample'"))
      return rows(sample ? [{ redacted_summary: sample }] : []);
    if (sql === 'SELECT clock_timestamp() AS now')
      return rows([{ now: new Date(clock.now) }]);
    if (sql.includes('SELECT extract(epoch'))
      return rows([{ milliseconds: clock.now }]);
    if (
      sql.includes(
        "FROM jobs WHERE project_id=$1 AND run_id=$2 AND status='running'",
      )
    )
      return rows(
        [...state.jobs.values()].filter((j) => j.status === 'running'),
      );
    if (sql.includes("'{activeSeconds}'")) {
      run.budgetUsed.activeSeconds += params[2];
      return rows();
    }
    if (sql.includes("'active.sample'")) {
      sample = params[2];
      return rows();
    }
    if (sql.startsWith('UPDATE jobs SET status=$2, lease_until=NULL')) {
      state.jobs.get(params[0]).status = params[1];
      return rows();
    }
    if (sql.startsWith('SELECT * FROM jobs WHERE')) {
      const snapshot = structuredClone([...state.jobs.values()]);
      if (sql.endsWith('FOR UPDATE')) beforeQueueRefresh();
      return rows(
        sql.endsWith('SKIP LOCKED')
          ? snapshot.filter((job) => job.id !== busyJobId)
          : snapshot,
      );
    }
    if (sql.includes('id <> ALL($3::uuid[])'))
      return rows(
        [...state.jobs.keys()].filter((id) => !params[2].includes(id)),
      );
    if (sql.includes('FROM input_requests') && sql.includes("='pending'"))
      return rows(
        state.inputs
          .filter((i) => i.status === 'pending')
          .map((i) => ({ document: i })),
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
    if (sql.includes('JOIN verdicts v ON v.attempt_id=a.id'))
      return rows(
        state.attempts.filter((a) => a.jobId === params[1] && a.verdict),
      );
    if (sql.includes('LEFT JOIN final_valid_verdicts'))
      return rows(
        [...state.cases.keys()].map((id) => ({
          started: state.attempts.some((a) => a.caseId === id),
        })),
      );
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
    clock,
    scope,
    proof,
    setBusyJob: (job) => {
      busyJobId = job?.id;
    },
    setBeforeQueueRefresh: (fn) => {
      beforeQueueRefresh = fn;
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

test('input expiry cancels a planner in backoff and reports without waiting for its due time', async () => {
  const { coordinator, manager, run, state, clock, scope, proof, addJob } =
    stopFixture();
  const input = pendingInput(run, clock.now - 1000);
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
  const { coordinator, manager, run, state, clock, addJob } = fixture;
  manager.status = 'interrupted';
  const input = pendingInput(run, clock.now - 1000);
  state.inputs.push(input);
  let retry;
  fixture.setBeforeQueueRefresh(() => {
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
  fixture.setBusyJob(null);
  await coordinator.tick(run.projectId);
  assert.equal(retry.status, 'cancelled');
  assert.equal(run.terminationReason, 'input_timeout');
  assert.equal(run.status, 'completed');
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
      assert.ok(!state.events.some((event) => event.type === 'report.ready'));
    }
  });
}
