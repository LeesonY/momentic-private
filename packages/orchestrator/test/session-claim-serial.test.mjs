import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { claimTask, LeaseRepository } from '../../storage/dist/leases.js';
import { PREFETCH_RETRY } from '../dist/core.js';
import { sessionFixture } from './fixtures/session.mjs';

function claimFixture({
  sharingPolicy = 'exclusive_run',
  executionMode = 'smoke',
  managed = true,
  requiresLogin = true,
  role = 'executor',
  stage = 'execute',
  signedOut = false,
  onRunLock = () => {},
} = {}) {
  const fixture = sessionFixture({ executionMode });
  const authProfileId = randomUUID();
  fixture.run.effectiveConfig.authProfileVersion = 1;
  const explored = role === 'explorer';
  const assignee = ['executor', 'reproducer'].includes(role);
  const record = assignee
    ? fixture.addCase('not_run', { requiresLogin })
    : null;
  const task = fixture.addJob(record?.definition.id ?? null, {
    role,
    stage,
    status: 'queued',
    attempt: 1,
    ...(explored && signedOut ? { result: { signedOut: true } } : {}),
  });
  task.available_at = new Date(Date.now() - 1000);
  const scope = { projectId: fixture.run.projectId, workerId: 'worker-1' };
  fixture.coordinator.prefetchLeaseRun = async () => {
    fixture.state.queries.push({
      sql: 'SELECT jsonb_build_object(...) FROM runs; run_stats(run_id)',
      params: [],
    });
    return {
      run: fixture.run,
      runId: fixture.run.id,
      eventSeq: String(fixture.state.seq),
      role: task.role,
      document: task.document,
      result: task.result,
    };
  };
  let busyHolder = null;
  let expiredInput = false;
  let recoveryOpen = false;
  let lockAcquired = false;
  let leasesWritten = 0;
  const clock = { now: Date.now() };
  let activeSample;
  const query = fixture.client.query.bind(fixture.client);

  fixture.client.query = async (sql, params = []) => {
    if (sql.startsWith("SET LOCAL lock_timeout = '3s'")) return { rows: [] };
    if (sql.startsWith('SELECT jsonb_build_object'))
      return { rows: [{ dto: fixture.run }] };
    if (sql.includes('SELECT j.* FROM jobs j JOIN task_leases')) {
      fixture.state.queries.push({ sql, params });
      return { rows: task.status === 'running' ? [{ ...task }] : [] };
    }
    if (
      sql.includes(
        'SELECT j.*,r.context_version,r.status run_status FROM jobs j',
      )
    ) {
      fixture.state.queries.push({ sql, params });
      assert.match(sql, /sharingPolicy/);
      assert.match(sql, /r.execution_mode = 'smoke'/);
      assert.match(sql, /requiresLogin/);
      assert.match(sql, /v.version = p.version/);
      const stopped = [
        'input_timeout',
        'model_failure',
        'setup_failure',
      ].includes(fixture.run.terminationReason);
      if (stopped) {
        assert.match(
          sql,
          /NOT IN \('budget_limit','input_timeout','model_failure','setup_failure'\)/,
        );
        if (
          role !== 'executor' ||
          stage !== 'recover' ||
          !recoveryOpen ||
          !sql.includes('FROM run_events e')
        )
          return { rows: [] };
      } else if (expiredInput && sql.includes('FROM input_requests i')) {
        assert.match(
          sql,
          /i\.document->>'status'='pending'.*expiresAt.*clock_timestamp\(\)/s,
        );
        return { rows: [] };
      }
      const isSession = managed && executionMode === 'smoke';
      const needsLogin = requiresLogin !== false;
      // Mirrors the claim SQL: executors/reproducers of a signed-in case and
      // every explorer that was not enqueued as a signed-out target sign in
      // themselves, so they queue behind a running self-signing task.
      const signsIn = explored
        ? task.document.summary === 'explore' && task.result?.signedOut !== true
        : ['executor', 'reproducer'].includes(task.role) &&
          ['execute', 'reproduce'].includes(task.document.summary) &&
          needsLogin;
      const blockedByExclusive =
        Boolean(busyHolder) &&
        isSession &&
        sharingPolicy === 'exclusive_run' &&
        signsIn &&
        busyHolder.authProfileId === authProfileId &&
        busyHolder.needsLogin;
      if (blockedByExclusive) return { rows: [] };
      return {
        rows: [
          {
            ...task,
            context_version: fixture.run.contextVersion,
            run_status: 'running',
          },
        ],
      };
    }
    if (
      sql.includes('context_version') &&
      sql.includes('termination_reason') &&
      sql.includes('FROM runs')
    ) {
      fixture.state.queries.push({ sql, params });
      fixture.state.queries.push({ sql, params });
      if (sql.includes('FOR NO KEY UPDATE')) {
        lockAcquired = true;
        onRunLock(fixture.run, () => {
          expiredInput = true;
        });
      }
      return {
        rows: [
          {
            context_version: fixture.run.contextVersion,
            status: 'running',
            termination_reason: fixture.run.terminationReason,
            budget_used: fixture.run.budgetUsed,
            event_seq: String(fixture.state.seq),
            phase: fixture.run.phase,
            completion: fixture.run.completion,
            version: fixture.run.version,
          },
        ],
      };
    }
    if (sql.includes('SELECT rb.active_sample')) {
      assert.equal(lockAcquired, true, 'sample active time under the run lock');
      return {
        rows: [
          {
            active_sample: activeSample ?? null,
            milliseconds: clock.now,
            active: [...fixture.state.jobs.values()].some(
              (j) => j.status === 'running',
            ),
          },
        ],
      };
    }
    if (sql.includes("action='active.sample'")) {
      assert.equal(lockAcquired, true, 'sample active time under the run lock');
      return { rows: activeSample ? [{ redacted_summary: activeSample }] : [] };
    }
    if (sql.includes("'{activeSeconds}'")) {
      fixture.run.budgetUsed.activeSeconds += params[2];
      activeSample = params[3];
      return { rows: [] };
    }
    if (sql.startsWith('UPDATE run_budgets SET active_sample=$3')) {
      activeSample = params[2];
      return { rows: [] };
    }
    if (sql.includes('AS budget_closed')) {
      assert.equal(lockAcquired, true, 'refresh budget after locking the run');
      return {
        rows: [
          {
            budget_closed:
              fixture.run.budgetUsed.activeSeconds >=
              fixture.run.effectiveConfig.budget.maxActiveSeconds,
          },
        ],
      };
    }
    if (sql.includes('AS recovery_open'))
      return { rows: [{ recovery_open: recoveryOpen }] };
    if (sql.includes('SELECT EXISTS (SELECT 1 FROM input_requests i')) {
      assert.equal(
        lockAcquired,
        true,
        'refresh pending inputs after locking the run',
      );
      return { rows: [{ expired: expiredInput }] };
    }
    if (sql.includes('AS active') && sql.includes('JOIN task_leases'))
      return { rows: [{ active: true }] };
    if (sql.includes('pg_try_advisory_xact_lock'))
      return { rows: [{ locked: true }] };
    if (sql.includes('count(*) FILTER'))
      return { rows: [{ children: 0, project: 0, control: 0 }] };
    if (
      sql.includes('SELECT j.* FROM jobs j JOIN task_leases') ||
      sql.includes('AS lease_active')
    )
      return {
        rows:
          task.status === 'running' ? [{ ...task, lease_active: true }] : [],
      };
    if (sql.includes('UPDATE jobs SET lease_until='))
      return { rows: [{ lease_until: task.lease_until }] };
    if (sql.includes("UPDATE jobs SET status='running'")) {
      task.status = 'running';
      task.worker_id = params[1];
      task.lease_until = new Date(Date.now() + 45000);
      task.fencing_token = String(Number(task.fencing_token) + 1);
      return { rows: [task] };
    }
    if (sql.includes('INSERT INTO task_leases')) {
      leasesWritten++;
      return { rows: [] };
    }
    return query(sql, params);
  };

  const setBusyHolder = (holder) => {
    busyHolder = holder;
  };

  return {
    fixture,
    task,
    scope,
    setBusyHolder,
    authProfileId,
    setExpiredInput: () => {
      expiredInput = true;
    },
    setRecoveryOpen: (open = true) => {
      recoveryOpen = open;
    },
    clock,
    setActiveSample: (sample) => {
      activeSample = sample;
    },
    leasesWritten: () => leasesWritten,
  };
}

test('exclusive_run session tasks are held in queue while another self-signing task is running', async () => {
  const { fixture, task, scope, setBusyHolder, authProfileId } = claimFixture({
    sharingPolicy: 'exclusive_run',
  });
  setBusyHolder({ authProfileId, needsLogin: true });
  const skipped = await claimTask(fixture.client, scope, 45, {
    children: true,
    control: false,
  });
  assert.equal(skipped, null);
  assert.equal(task.status, 'queued');

  setBusyHolder(null);
  const claimed = await claimTask(fixture.client, scope, 45, {
    children: true,
    control: false,
  });
  assert.ok(claimed);
  assert.equal(claimed.task.id, task.id);
  assert.equal(task.status, 'running');
});

test('shared_state profiles can claim while another task is running', async () => {
  const { fixture, task, scope, setBusyHolder, authProfileId } = claimFixture({
    sharingPolicy: 'shared_state',
  });
  setBusyHolder({ authProfileId, needsLogin: true });
  const claimed = await claimTask(fixture.client, scope, 45, {
    children: true,
    control: false,
  });
  assert.ok(claimed);
  assert.equal(claimed.task.id, task.id);
});

test('cases with requiresLogin=false can claim immediately even if exclusive account is busy', async () => {
  const { fixture, task, scope, setBusyHolder, authProfileId } = claimFixture({
    sharingPolicy: 'exclusive_run',
    requiresLogin: false,
  });
  setBusyHolder({ authProfileId, needsLogin: true });
  const claimed = await claimTask(fixture.client, scope, 45, {
    children: true,
    control: false,
  });
  assert.ok(claimed);
  assert.equal(claimed.task.id, task.id);
});

test('regression runs ignore exclusive session serialization at claim time', async () => {
  const { fixture, task, scope, setBusyHolder, authProfileId } = claimFixture({
    sharingPolicy: 'exclusive_run',
    executionMode: 'regression',
    managed: false,
  });
  setBusyHolder({ authProfileId, needsLogin: true });
  const claimed = await claimTask(fixture.client, scope, 45, {
    children: true,
    control: false,
  });
  assert.ok(claimed);
  assert.equal(claimed.task.id, task.id);
});

test('a signed-in exploration queues behind a running self-signing task', async () => {
  const { fixture, task, scope, setBusyHolder, authProfileId } = claimFixture({
    role: 'explorer',
    stage: 'explore',
  });
  setBusyHolder({ authProfileId, needsLogin: true });
  assert.equal(
    await claimTask(fixture.client, scope, 45, {
      children: true,
      control: false,
    }),
    null,
  );
  assert.equal(task.status, 'queued');
  setBusyHolder(null);
  const claimed = await claimTask(fixture.client, scope, 45, {
    children: true,
    control: false,
  });
  assert.equal(claimed?.task.id, task.id);
});

test('a signed-out exploration never waits for the exclusive account', async () => {
  const { fixture, task, scope, setBusyHolder, authProfileId } = claimFixture({
    role: 'explorer',
    stage: 'explore',
    signedOut: true,
  });
  setBusyHolder({ authProfileId, needsLogin: true });
  const claimed = await claimTask(fixture.client, scope, 45, {
    children: true,
    control: false,
  });
  assert.equal(claimed?.task.id, task.id);
});

test('an executor queues behind a running signed-in exploration', async () => {
  const { fixture, task, scope, setBusyHolder, authProfileId } = claimFixture({
    role: 'executor',
    stage: 'execute',
  });
  // The holder is the explorer that signed in; both share the account.
  setBusyHolder({ authProfileId, needsLogin: true });
  assert.equal(
    await claimTask(fixture.client, scope, 45, {
      children: true,
      control: false,
    }),
    null,
  );
  assert.equal(task.status, 'queued');
  // A holder that explored signed out does not hold the account.
  setBusyHolder({ authProfileId, needsLogin: false });
  const claimed = await claimTask(fixture.client, scope, 45, {
    children: true,
    control: false,
  });
  assert.equal(claimed?.task.id, task.id);
});

for (const [role, stage] of [
  ['coordinator', 'plan'],
  ['finalizer', 'finalize'],
]) {
  test(`input timeout prevents claim of a ready ${stage} job`, async () => {
    const { fixture, scope, task } = claimFixture({ role, stage });
    fixture.run.terminationReason = 'input_timeout';
    assert.equal(await claimTask(fixture.client, scope), null);
    assert.equal(task.status, 'queued');
  });
}

test('claim rechecks the stop reason after locking the run', async () => {
  const { fixture, scope, task } = claimFixture({
    role: 'coordinator',
    stage: 'plan',
    onRunLock: (run) => {
      run.terminationReason = 'input_timeout';
    },
  });
  assert.equal(await claimTask(fixture.client, scope), null);
  assert.equal(fixture.run.terminationReason, 'input_timeout');
  assert.equal(task.status, 'queued');
});

test('validateLease prefetched the Run DTO before taking job/run locks', async () => {
  const { fixture, scope } = claimFixture({
    role: 'coordinator',
    stage: 'plan',
  });
  const { task, ...lease } = await claimTask(fixture.client, scope);
  const proof = { ...lease, taskId: task.id };
  const start = fixture.state.queries.length;
  delete fixture.coordinator.validateLease;
  const prefetched = await fixture.coordinator.prefetchLeaseRun(
    fixture.client,
    scope,
    proof,
  );

  await fixture.coordinator.validateLease(
    fixture.client,
    scope,
    proof,
    false,
    false,
    'update',
    prefetched,
  );

  const sql = fixture.state.queries.slice(start).map(({ sql }) => sql);
  const dto = sql.findIndex(
    (query) =>
      query.includes('SELECT jsonb_build_object') &&
      query.includes('run_stats('),
  );
  const jobLock = sql.findIndex((query) => query.includes('FOR UPDATE OF j,l'));
  const runLock = sql.findIndex(
    (query) =>
      query.includes('SELECT id FROM runs') && query.includes('FOR UPDATE'),
  );
  assert.ok(
    dto >= 0,
    `runDTO stats projection is fetched: ${JSON.stringify(sql)}`,
  );
  assert.ok(jobLock > dto, 'job/lease locks follow DTO prefetch');
  assert.ok(runLock > jobLock, 'run lock follows the fenced job/lease lock');
  assert.ok(
    sql
      .slice(runLock + 1)
      .some((query) => query.includes('COALESCE(b.used,r.budget_used)')),
    'current budget is revalidated after acquiring the run lock',
  );
});

test('work retries a run-context snapshot race after its transaction rolls back', async () => {
  const fixture = sessionFixture();
  fixture.coordinator.db = {
    actor: async (_actor, work) => work(fixture.client),
  };
  const job = fixture.addJob(null, { role: 'executor', stage: 'execute' });
  const scope = { projectId: fixture.run.projectId, workerId: 'worker-1' };
  const proof = {
    taskId: job.id,
    fencingToken: Number(job.fencing_token),
    leaseToken: 'prefetch-retry-test',
    contextVersion: fixture.run.contextVersion,
  };
  let prefetched = 0;
  let validated = 0;
  const locked = new Error('reached the run lock');
  fixture.coordinator.prefetchLeaseRun = async () => {
    prefetched += 1;
    return {
      run: fixture.run,
      runId: fixture.run.id,
      eventSeq: String(fixture.state.seq),
      role: 'executor',
      document: job.document,
      result: job.result,
    };
  };
  fixture.coordinator.validateLease = async (...args) => {
    validated += 1;
    // No prefetched snapshot: the caller takes the locks before reading.
    if (args[6] === undefined) throw locked;
    throw PREFETCH_RETRY;
  };

  await assert.rejects(
    fixture.coordinator.work(scope, proof),
    (error) => error === locked,
  );
  assert.equal(prefetched, 2, 'two unlocked reads');
  assert.equal(validated, 3, 'the third try locks the run before reading');
});

test('input timeout fences an already-issued ordinary lease', async () => {
  const { fixture, scope } = claimFixture({
    role: 'coordinator',
    stage: 'plan',
  });
  const { task, ...lease } = await claimTask(fixture.client, scope);
  const proof = { ...lease, taskId: task.id };
  fixture.run.terminationReason = 'input_timeout';
  delete fixture.coordinator.validateLease;
  const leases = new LeaseRepository({
    worker: (_scope, work) => work(fixture.client),
  });
  const prefetched = await fixture.coordinator.prefetchLeaseRun(
    fixture.client,
    scope,
    proof,
  );
  await assert.rejects(
    fixture.coordinator.validateLease(
      fixture.client,
      scope,
      proof,
      false,
      false,
      'update',
      prefetched,
    ),
    { code: 'LEASE_EXPIRED' },
  );
  await assert.rejects(leases.resolveAuth(scope, proof, randomUUID(), 1, {}), {
    code: 'SCOPE_CHANGED',
  });
  assert.equal((await leases.heartbeat(scope, proof)).cancelRequested, true);
});

test('coordinator claim refuses an expired pending input even before the timeout sweep commits', async () => {
  const { fixture, scope, setExpiredInput, leasesWritten } = claimFixture({
    role: 'coordinator',
    stage: 'plan',
  });
  setExpiredInput();
  assert.equal(await fixture.coordinator.claim(scope), null);
  assert.equal(leasesWritten(), 0);
});

test('coordinator claim rechecks input expiry under the run lock', async () => {
  const { fixture, scope, task, leasesWritten } = claimFixture({
    role: 'coordinator',
    stage: 'plan',
    onRunLock: (_run, expire) => expire(),
  });
  assert.equal(await fixture.coordinator.claim(scope), null);
  assert.equal(fixture.run.terminationReason, null);
  assert.equal(task.status, 'queued');
  assert.equal(leasesWritten(), 0);
});

test('claim cannot issue recovery once stopTask settles active time at the cap', async () => {
  const { fixture, scope, task, leasesWritten, setRecoveryOpen } = claimFixture(
    {
      stage: 'recover',
      onRunLock: (run) => {
        run.terminationReason = 'model_failure';
        run.budgetUsed.activeSeconds =
          run.effectiveConfig.budget.maxActiveSeconds;
      },
    },
  );
  setRecoveryOpen();
  assert.equal(await fixture.coordinator.claim(scope), null);
  assert.equal(fixture.run.terminationReason, 'model_failure');
  assert.equal(task.status, 'queued');
  assert.equal(leasesWritten(), 0);
});

test('claim charges an unrecorded active second before minting recovery at the cap', async () => {
  const {
    fixture,
    scope,
    task,
    leasesWritten,
    setRecoveryOpen,
    clock,
    setActiveSample,
  } = claimFixture({ stage: 'recover' });
  const limit = fixture.run.effectiveConfig.budget.maxActiveSeconds;
  fixture.run.terminationReason = 'model_failure';
  fixture.run.budgetUsed.activeSeconds = limit - 1;
  setRecoveryOpen();
  setActiveSample({ sampleAt: clock.now - 1000, active: true, carry: 0 });
  assert.equal(await fixture.coordinator.claim(scope), null);
  assert.equal(fixture.run.budgetUsed.activeSeconds, limit);
  assert.equal(task.status, 'queued');
  assert.equal(leasesWritten(), 0);
});

test('claim rechecks the wall-clock recovery deadline under the run lock', async () => {
  const { fixture, scope, task, leasesWritten, setRecoveryOpen } = claimFixture(
    {
      stage: 'recover',
      onRunLock: () => setRecoveryOpen(false),
    },
  );
  fixture.run.terminationReason = 'model_failure';
  setRecoveryOpen();
  assert.equal(await fixture.coordinator.claim(scope), null);
  assert.equal(task.status, 'queued');
  assert.equal(leasesWritten(), 0);
});

test('lease expiry checks the locked run before cleanup and requeues recovery only outside a stop window', async () => {
  for (const [stage, stopReason, expected] of [
    // A recover task has no browser: another worker may finish it.
    ['recover', null, 'queued'],
    ['recover', 'input_timeout', 'interrupted'],
    ['execute', 'model_failure', 'interrupted'],
  ]) {
    const { fixture, scope, task } = claimFixture({ stage });
    const writes = [];
    task.status = 'running';
    let lockAvailable = false;
    let runLocked = false;
    const rows = (value = []) => ({ rows: value, rowCount: value.length });
    const client = {
      async query(sql, params) {
        if (sql.startsWith('SELECT is_admin()'))
          return rows([{ allowed: true }]);
        if (sql.includes('j.lease_until<=clock_timestamp()')) {
          assert.match(sql, /FOR UPDATE OF j SKIP LOCKED/);
          return rows([task]);
        }
        if (sql.startsWith('SELECT status,termination_reason FROM runs')) {
          assert.match(sql, /FOR UPDATE SKIP LOCKED$/);
          runLocked = lockAvailable;
          return runLocked
            ? rows([{ status: 'running', termination_reason: stopReason }])
            : rows();
        }
        assert.equal(
          runLocked,
          true,
          'no action, input or event writes before the run lock',
        );
        if (sql.startsWith('UPDATE jobs SET status=')) task.status = params[1];
        if (sql.startsWith('UPDATE') || sql.startsWith('INSERT'))
          writes.push(sql);
        return rows();
      },
    };
    const leases = new LeaseRepository(
      { actor: (_actor, work) => work(client) },
      { userId: fixture.run.creatorId },
    );
    assert.deepEqual(await leases.recoverExpired(scope), {
      requeued: 0,
      interrupted: 0,
    });
    assert.deepEqual(writes, []);
    assert.equal(task.status, 'running');
    lockAvailable = true;
    assert.deepEqual(await leases.recoverExpired(scope), {
      requeued: expected === 'queued' ? 1 : 0,
      interrupted: expected === 'queued' ? 0 : 1,
    });
    assert.equal(task.status, expected);
    assert.ok(writes.some((sql) => sql.includes('UPDATE input_requests')));
  }
});

test('input timeout still permits local verdict recovery, but no model reservation', async () => {
  const { fixture, scope, setRecoveryOpen } = claimFixture({
    stage: 'recover',
  });
  fixture.run.terminationReason = 'input_timeout';
  const leases = new LeaseRepository(
    { actor: (_actor, work) => work(fixture.client) },
    { userId: fixture.run.creatorId },
  );
  assert.equal(
    await leases.claim(scope),
    null,
    'missing or elapsed window fails closed',
  );
  assert.equal(
    await claimTask(fixture.client, scope),
    null,
    'raw worker cannot verify the window',
  );
  setRecoveryOpen();
  const { task, ...lease } = await leases.claim(scope);
  const proof = { ...lease, taskId: task.id };
  delete fixture.coordinator.validateLease;
  const prefetched = await fixture.coordinator.prefetchLeaseRun(
    fixture.client,
    scope,
    proof,
  );
  const { job } = await fixture.coordinator.validateLease(
    fixture.client,
    scope,
    proof,
    false,
    false,
    'update',
    prefetched,
  );
  assert.equal(job.id, task.id);
  const rawLeases = new LeaseRepository({
    worker: (_scope, work) => work(fixture.client),
  });
  await assert.rejects(
    rawLeases.resolveAuth(scope, proof, randomUUID(), 1, {}),
    {
      code: 'SCOPE_CHANGED',
    },
  );
  assert.equal((await leases.heartbeat(scope, proof)).cancelRequested, false);
  await assert.rejects(
    fixture.coordinator.reserve(fixture.client, scope, proof, 'model', {
      modelCalls: 1,
    }),
    { code: 'LEASE_EXPIRED' },
  );
});
