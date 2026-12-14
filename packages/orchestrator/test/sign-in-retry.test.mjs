import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  SIGN_IN_CONTENTION_RETRY_SECONDS,
  SIGN_IN_RETRY_DELAYS_SECONDS,
  deferTaskForModelOutage,
  deferTaskForSignInRetry,
} from '../dist/index.js';

function harness({
  role = 'executor',
  summary = role === 'explorer' ? 'explore' : 'execute',
  executionMode = 'smoke',
  status = 'running',
  acted = false,
  actedFence = 3,
  historicalUnknownSubmit = false,
  breaker = false,
  session = true,
  queueAhead = 0,
  expiredContention = false,
  signInRetry = undefined,
  sessionManaged = true,
  authExpiryReadRetryCount = 0,
  businessWrites = false,
} = {}) {
  const projectId = randomUUID(),
    runId = randomUUID(),
    taskId = randomUUID();
  const txs = [];
  const params = [];
  const job = {
    id: taskId,
    run_id: runId,
    role,
    case_id: null,
    document: {
      id: taskId,
      runId,
      role,
      caseId: null,
      status: 'running',
      attempt: 1,
      summary,
      elapsedSeconds: 0,
    },
    result: {
      ...(signInRetry ? { signInRetry } : {}),
      ...(authExpiryReadRetryCount ? { authExpiryReadRetryCount } : {}),
    },
  };
  const run = {
    id: runId,
    projectId,
    status,
    executionMode,
    terminationReason: null,
    budgetUsed: { activeSeconds: 0 },
    effectiveConfig: {
      authProfileId: randomUUID(),
      budget: { maxActiveSeconds: 600 },
    },
  };
  let current;
  const client = {
    async query(sql, values = []) {
      current.push(sql);
      params.push({ sql, values });
      if (
        sql.includes("tool_call->>'name'='submit_auth'") &&
        sql.includes('fencing_token=$4')
      ) {
        const found =
          (acted && values[3] === actedFence) || historicalUnknownSubmit;
        return { rows: found ? [{}] : [], rowCount: found ? 1 : 0 };
      }
      if (sql.includes('auth_profile_login_breaker_open('))
        return { rows: breaker ? [{}] : [], rowCount: breaker ? 1 : 0 };
      if (sql.includes('business_write_kind IS NOT NULL'))
        return {
          rows: businessWrites ? [{}] : [],
          rowCount: businessWrites ? 1 : 0,
        };
      if (sql.includes("end_reason='signed_in'"))
        return { rows: session ? [{}] : [], rowCount: session ? 1 : 0 };
      if (sql.includes(' AS expired'))
        return { rows: [{ expired: expiredContention }], rowCount: 1 };
      if (sql.includes('AS now_at') && sql.includes('AS ahead'))
        return {
          rows: [
            {
              now_at: new Date().toISOString(),
              ahead: queueAhead,
              retry_at: new Date(Date.now() + 15_000).toISOString(),
            },
          ],
          rowCount: 1,
        };
      if (sql.includes('SELECT auth_profile_id FROM runs'))
        return {
          rows: [{ auth_profile_id: run.effectiveConfig.authProfileId }],
          rowCount: 1,
        };
      if (sql.includes('AS ahead'))
        return { rows: [{ ahead: queueAhead }], rowCount: 1 };
      if (sql.includes('AS available_at'))
        return {
          rows: [{ available_at: new Date().toISOString() }],
          rowCount: 1,
        };
      if (
        sql.includes('FROM auth_execution_sessions') &&
        sql.includes('fencing_token')
      )
        return { rows: session ? [{}] : [], rowCount: session ? 1 : 0 };
      if (sql.includes('AS since')) {
        const since = values[0] ? new Date(values[0]) : new Date();
        return { rows: [{ since: since.toISOString() }], rowCount: 1 };
      }
      if (sql.startsWith('SELECT event_seq FROM runs'))
        return { rows: [{ event_seq: '1' }], rowCount: 1 };
      if (sql.startsWith("UPDATE jobs SET status='queued'"))
        return { rows: [{ available_at: new Date() }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
  const ended = [];
  const coordinator = {
    async tx(work) {
      current = [];
      txs.push(current);
      return work(client);
    },
    async validateLease() {
      return { job, run };
    },
    async pulse() {},
    async releaseSlots() {},
    sessions: {
      async read() {
        return sessionManaged ? {} : null;
      },
    },
    authExecution: {
      async endTaskSignIn(_client, _project, id, reason) {
        ended.push({ id, reason });
      },
    },
  };
  const proof = {
    taskId,
    leaseToken: 'tok',
    fencingToken: 3,
    contextVersion: 1,
  };
  return {
    defer: (code) =>
      deferTaskForSignInRetry(
        coordinator,
        { projectId, workerId: 'w' },
        proof,
        { code },
      ),
    deferExpiredRead: (expiryRead) =>
      deferTaskForSignInRetry(
        coordinator,
        { projectId, workerId: 'w' },
        proof,
        { code: 'AUTH_EXPIRED', expiryRead },
      ),
    txs,
    params,
    ended,
    taskId,
  };
}

const requeueOf = (h) =>
  h.params.find(({ sql }) => sql.startsWith("UPDATE jobs SET status='queued'"));

test('sign-in retry: only transient codes of a self sign-in executor/explorer are requeued', async () => {
  for (const code of ['AUTH_FAILED', 'AGENT_LOGIN_BLOCKED', 'MODEL_FAILURE']) {
    const h = harness();
    assert.equal(await h.defer(code), false, code);
    assert.equal(h.txs.length, 0);
  }
  for (const role of ['finalizer', 'coordinator'])
    assert.equal(await harness({ role }).defer('MODEL_TIMEOUT'), false, role);
  assert.equal(
    await harness({ role: 'reproducer' }).defer('MODEL_TIMEOUT'),
    false,
  );
  assert.equal(
    await harness({ sessionManaged: false }).defer('MODEL_TIMEOUT'),
    false,
    'not a task-local sign-in',
  );
  assert.equal(
    await harness({ executionMode: 'regression' }).defer('MODEL_TIMEOUT'),
    false,
  );
  assert.equal(
    await harness({ status: 'cancelling' }).defer('MODEL_TIMEOUT'),
    false,
  );
  for (const code of ['MODEL_TIMEOUT', 'SERVICE_UNAVAILABLE', 'RATE_LIMITED'])
    assert.equal(await harness().defer(code), true, code);
  assert.equal(
    await harness({ role: 'explorer' }).defer('MODEL_TIMEOUT'),
    true,
  );
});

test('auth-expiry read recovery requeues once only after a successful task-local sign-in', async () => {
  const failure = {
    method: 'GET',
    path: '/api/read-only',
    status: 401,
  };
  assert.equal(await harness().deferExpiredRead(undefined), false);
  assert.equal(
    await harness().deferExpiredRead({ ...failure, status: 500 }),
    false,
  );

  const retry = harness({ acted: true });
  assert.equal(await retry.deferExpiredRead(failure), true);
  const requeue = requeueOf(retry);
  assert.equal(requeue.values[2], SIGN_IN_CONTENTION_RETRY_SECONDS);
  const metadata = JSON.parse(requeue.values[5]);
  assert.equal(metadata.authExpiryReadRetryCount, 1);
  assert.deepEqual(metadata.authExpiryReadFailure, failure);
  assert.equal(JSON.parse(requeue.values[1]).lastCode, 'AUTH_EXPIRED');

  assert.equal(
    await harness({ authExpiryReadRetryCount: 1 }).deferExpiredRead(failure),
    false,
    'at most one auth-expiry reread requeue is allowed per job',
  );
  assert.equal(
    await harness({ breaker: true }).deferExpiredRead(failure),
    false,
    'an open credential breaker blocks the reauthentication',
  );
  assert.equal(
    await harness({ session: false }).deferExpiredRead(failure),
    false,
    'without a prior verified task sign-in there is no expired session to renew',
  );
  assert.equal(
    await harness({ businessWrites: true }).deferExpiredRead(failure),
    false,
    'a task with a business write is never replayed for auth recovery',
  );
});

test('sign-in retry never replays an attempt that issued a submit, nor one behind an open credential breaker', async () => {
  const submitted = harness({ acted: true, session: true });
  assert.equal(await submitted.defer('MODEL_TIMEOUT'), false);
  assert.equal(requeueOf(submitted), undefined);
  const historicalSubmit = harness({
    acted: true,
    actedFence: 2,
    session: false,
  });
  assert.equal(
    await historicalSubmit.defer('RATE_LIMITED'),
    true,
    'a submit from an earlier fence must not block current-fence contention',
  );
  assert.equal(
    requeueOf(historicalSubmit).values[2],
    SIGN_IN_CONTENTION_RETRY_SECONDS,
  );
  const contended = harness({ acted: true, session: false });
  assert.equal(await contended.defer('RATE_LIMITED'), false);
  const unknownHistoricalSubmit = harness({
    historicalUnknownSubmit: true,
    session: false,
  });
  assert.equal(
    await unknownHistoricalSubmit.defer('RATE_LIMITED'),
    false,
    'an unresolved submit from an older fence must never be replayed',
  );
  const broken = harness({ breaker: true });
  assert.equal(await broken.defer('SERVICE_UNAVAILABLE'), false);
  assert.equal(requeueOf(broken), undefined);
});

test('reproducer receives only bounded pure-contention retries, without provider retry budget', async () => {
  const first = harness({
    role: 'reproducer',
    summary: 'reproduce',
    session: false,
    signInRetry: { providerRetries: 3 },
  });
  assert.equal(await first.defer('RATE_LIMITED'), true);
  const requeue = requeueOf(first);
  assert.equal(requeue.values[2], SIGN_IN_CONTENTION_RETRY_SECONDS);
  const firstState = JSON.parse(requeue.values[1]);
  assert.equal(firstState.providerRetries, 3);
  assert.equal(firstState.source, 'contention');

  const providerAfterContention = harness({
    signInRetry: {
      providerRetries: 2,
      source: 'provider',
      contentionSince: new Date(Date.now() - 100_000).toISOString(),
    },
  });
  assert.equal(await providerAfterContention.defer('RATE_LIMITED'), true);
  const providerState = JSON.parse(
    requeueOf(providerAfterContention).values[1],
  );
  assert.equal(providerState.source, 'provider');
  assert.equal(providerState.providerRetries, 3);
  assert.equal(providerState.contentionSince, null);

  const provider = harness({
    role: 'reproducer',
    summary: 'reproduce',
    session: true,
  });
  assert.equal(await provider.defer('RATE_LIMITED'), false);
  assert.equal(requeueOf(provider), undefined);
});

test('provider failures retry at most three times with 20/60/180 s backoff', async () => {
  assert.deepEqual([...SIGN_IN_RETRY_DELAYS_SECONDS], [20, 60, 180]);
  for (let prior = 0; prior < 3; prior += 1) {
    const h = harness({
      signInRetry: prior
        ? { providerRetries: prior, lastCode: 'MODEL_TIMEOUT' }
        : undefined,
    });
    assert.equal(await h.defer('MODEL_TIMEOUT'), true);
    const requeue = requeueOf(h);
    assert.equal(requeue.values[2], SIGN_IN_RETRY_DELAYS_SECONDS[prior]);
    const patch = JSON.parse(requeue.values[1]);
    assert.equal(patch.providerRetries, prior + 1);
    assert.equal(patch.lastCode, 'MODEL_TIMEOUT');
    assert.equal(patch.source, 'provider');
    assert.equal(patch.contentionSince, null);
  }
  const spent = harness({ signInRetry: { providerRetries: 3 } });
  assert.equal(await spent.defer('MODEL_TIMEOUT'), false);
  assert.equal(requeueOf(spent), undefined);
  // A model 429 inside the sign-in flow (its session exists) is a provider
  // failure, not contention.
  const limited = harness({ signInRetry: { providerRetries: 3 } });
  assert.equal(await limited.defer('RATE_LIMITED'), false);
});

test('sign-in contention waits up to 60 minutes, preserves FIFO rank, and does not spend provider retries', async () => {
  const scheduled = harness({
    session: false,
    queueAhead: 7,
    signInRetry: { providerRetries: 3 },
  });
  assert.equal(await scheduled.defer('RATE_LIMITED'), true);
  const requeue = requeueOf(scheduled);
  assert.equal(requeue.values[2], SIGN_IN_CONTENTION_RETRY_SECONDS);
  assert.equal(
    requeue.values[4],
    7,
    'the older claim receives the first microsecond FIFO slot',
  );
  const patch = JSON.parse(requeue.values[1]);
  assert.equal(typeof patch.contentionSince, 'string');
  assert.equal(patch.providerRetries, 3);
  assert.equal(patch.source, 'contention');

  const recent = new Date(Date.now() - 60_000).toISOString();
  const again = harness({
    session: false,
    signInRetry: { contentionSince: recent, source: 'contention' },
  });
  assert.equal(await again.defer('RATE_LIMITED'), true);
  assert.equal(
    JSON.parse(requeueOf(again).values[1]).contentionSince,
    recent,
    'the FIFO position starts at the first contention',
  );

  const old = new Date(Date.now() - 59 * 60_000).toISOString();
  const stillWaiting = harness({
    session: false,
    signInRetry: { contentionSince: old, source: 'contention' },
  });
  assert.equal(await stillWaiting.defer('RATE_LIMITED'), true);
  assert.equal(
    JSON.parse(requeueOf(stillWaiting).values[1]).contentionSince,
    old,
    'a long wait does not turn contention into a blocked case',
  );
});

test('contention older than 60 minutes is reported as RATE_LIMITED instead of being requeued', async () => {
  const expired = harness({
    session: false,
    expiredContention: true,
    signInRetry: {
      providerRetries: 0,
      lastCode: 'RATE_LIMITED',
      source: 'contention',
      contentionSince: new Date(Date.now() - 61 * 60_000).toISOString(),
      queuePosition: 1,
      contentionAvailableAt: new Date().toISOString(),
      admittedAt: null,
    },
  });
  assert.equal(await expired.defer('RATE_LIMITED'), false);
  assert.equal(requeueOf(expired), undefined);
});

test('a requeued sign-in releases only its own task: lease, slot, session; never run-wide initializing locks', async () => {
  const h = harness();
  assert.equal(await h.defer('SERVICE_UNAVAILABLE'), true);
  const [main, probe] = h.txs;
  assert.ok(
    main.some((sql) => sql.startsWith('UPDATE task_leases SET released_at')),
  );
  assert.ok(
    main.some((sql) =>
      sql.startsWith("UPDATE auth_execution_sessions SET status='ended'"),
    ),
  );
  assert.ok(
    !main.some((sql) => sql.includes("phase='initializing'")),
    "other tasks' in-flight sign-in locks stay held",
  );
  assert.deepEqual(h.ended, [{ id: h.taskId, reason: 'interrupted' }]);
  const audit = h.params.find(({ sql }) =>
    sql.includes("'auth.sign_in.retry_scheduled'"),
  );
  assert.deepEqual(Object.keys(audit.values[2]).sort(), [
    'availableAt',
    'contention',
    'delaySeconds',
    'providerRetries',
    'queuePosition',
    'reasonCode',
    'role',
    'source',
    'taskId',
  ]);
  assert.equal(probe.length, 1);
  assert.match(
    probe[0],
    /^UPDATE model_profile_circuit_breakers SET probe_task_id=NULL/,
  );
});

test('the model-outage deferral keeps releasing run-wide initializing locks after the shared requeue refactor', async () => {
  const projectId = randomUUID();
  const runId = randomUUID();
  const taskId = randomUUID();
  const profileId = randomUUID();
  const statements = [];
  const values = [];
  const client = {
    async query(sql, params = []) {
      statements.push(sql);
      values.push(...params);
      if (
        sql.includes('FROM model_profile_circuit_breakers') &&
        sql.includes('ANY($1::uuid[])')
      )
        return {
          rows: [
            {
              profile_id: profileId,
              cooldown_until: new Date(Date.now() + 60_000),
            },
          ],
          rowCount: 1,
        };
      if (sql.includes('FROM run_model_outage_waits'))
        return { rows: [{ spent: false }], rowCount: 1 };
      if (sql.startsWith('SELECT event_seq FROM runs'))
        return { rows: [{ event_seq: '1' }], rowCount: 1 };
      if (sql.startsWith("UPDATE jobs SET status='queued'"))
        return { rows: [{ available_at: new Date() }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
  const job = {
    id: taskId,
    run_id: runId,
    role: 'executor',
    case_id: null,
    document: {
      id: taskId,
      runId,
      role: 'executor',
      caseId: null,
      status: 'running',
      attempt: 1,
      summary: 'execute',
      elapsedSeconds: 0,
    },
    result: {},
  };
  const run = {
    id: runId,
    projectId,
    status: 'running',
    terminationReason: null,
    budgetUsed: { activeSeconds: 0 },
    effectiveConfig: {
      budget: { maxActiveSeconds: 600 },
      models: { executor: { profileId, version: 1 } },
    },
  };
  const coordinator = {
    async tx(work) {
      return work(client);
    },
    async validateLease() {
      return { job, run };
    },
    async pulse() {},
    async releaseSlots() {},
    authExecution: { async endTaskSignIn() {} },
  };
  assert.equal(
    await deferTaskForModelOutage(
      coordinator,
      { projectId, workerId: 'w' },
      { taskId, leaseToken: 't', fencingToken: 1, contextVersion: 1 },
      { code: 'SERVICE_UNAVAILABLE' },
    ),
    true,
  );
  assert.ok(statements.some((sql) => sql.includes("phase='initializing'")));
  assert.ok(
    statements.some((sql) => sql.startsWith('UPDATE steps s SET document=')),
  );
  assert.ok(
    values.some(
      (value) =>
        typeof value === 'string' &&
        value.includes('Task paused due to model provider outage'),
    ),
  );
});
