import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS } from '@localqa/storage';
import {
  deferTaskForModelOutage,
  startRunModelOutageWait,
} from '../dist/index.js';
import { sessionFixture } from './fixtures/session.mjs';

test('startRunModelOutageWait atomically guards both insert and conflict update on breaker state <> closed', async () => {
  const recorded = [];
  const projectId = randomUUID();
  const runId = randomUUID();
  const profileId = randomUUID();

  const clientWith = (rowCount) => ({
    async query(sql, params) {
      recorded.push({ sql, params });
      return { rows: [], rowCount };
    },
  });

  assert.equal(
    await startRunModelOutageWait(clientWith(0), {
      projectId,
      runId,
      profileId,
    }),
    false,
  );
  assert.equal(
    await startRunModelOutageWait(clientWith(1), {
      projectId,
      runId,
      profileId,
      waitLimitSeconds: 1800,
    }),
    true,
  );

  assert.equal(recorded.length, 2);
  const { sql, params } = recorded[0];
  assert.match(sql, /^INSERT INTO run_model_outage_waits\(/);
  assert.match(
    sql,
    /FROM model_profile_circuit_breakers b[\s\S]*WHERE b\.profile_id=\$3::uuid AND b\.state <> 'closed'/,
  );
  assert.match(
    sql,
    /ON CONFLICT \(run_id\) DO UPDATE SET[\s\S]*WHERE run_model_outage_waits\.waiting_since IS NULL[\s\S]*EXISTS \([\s\S]*FROM model_profile_circuit_breakers cb[\s\S]*cb\.profile_id=EXCLUDED\.profile_id AND cb\.state <> 'closed'/,
  );
  assert.doesNotMatch(sql, /FOR UPDATE/);
  assert.deepEqual(params, [
    projectId,
    runId,
    profileId,
    RUN_MODEL_OUTAGE_WAIT_LIMIT_SECONDS,
  ]);
  assert.deepEqual(recorded[1].params, [projectId, runId, profileId, 1800]);
});

test('deferTaskForModelOutage uses guarded wait insert and handles concurrent breaker close cleanly without locking breaker row', async () => {
  const buildHarness = ({ initialBreakerOpen = true, waitRowCount = 1 }) => {
    const projectId = randomUUID();
    const runId = randomUUID();
    const taskId = randomUUID();
    const profileId = randomUUID();
    const txs = [];
    let current;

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
        models: {
          executor: { profileId, version: 1 },
          assertion: { profileId, version: 1 },
          coordinator: { profileId, version: 1 },
        },
      },
    };
    const client = {
      async query(sql, params) {
        current.push({ sql, params });
        if (
          sql.includes('FROM model_profile_circuit_breakers') &&
          sql.includes('ANY($1::uuid[])')
        ) {
          return initialBreakerOpen
            ? {
                rows: [
                  {
                    profile_id: profileId,
                    cooldown_until: new Date(Date.now() + 60_000),
                  },
                ],
                rowCount: 1,
              }
            : { rows: [], rowCount: 0 };
        }
        if (sql.includes('FROM run_model_outage_waits'))
          return { rows: [{ spent: false }], rowCount: 1 };
        if (sql.startsWith('INSERT INTO run_model_outage_waits'))
          return { rows: [], rowCount: waitRowCount };
        if (sql.startsWith('SELECT event_seq FROM runs'))
          return { rows: [{ event_seq: '1' }], rowCount: 1 };
        if (sql.startsWith("UPDATE jobs SET status='queued'"))
          return { rows: [{ available_at: new Date() }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
    };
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
      authExecution: { async endTaskSignIn() {} },
    };
    return {
      txs,
      defer: () =>
        deferTaskForModelOutage(
          coordinator,
          { projectId, workerId: 'w-guard' },
          { taskId, leaseToken: 'tok', fencingToken: 1, contextVersion: 1 },
          { code: 'SERVICE_UNAVAILABLE' },
        ),
    };
  };

  // Already closed before read: refuses immediately with zero wait writes.
  const alreadyClosed = buildHarness({ initialBreakerOpen: false });
  assert.equal(await alreadyClosed.defer(), false);
  assert.equal(
    alreadyClosed.txs[0].some((q) =>
      q.sql.startsWith('INSERT INTO run_model_outage_waits'),
    ),
    false,
  );

  // Concurrent close between read and wait insert (guard returns 0 rows):
  // wait row is NOT written, job is still cleanly requeued (lease already
  // released by releaseTaskForRequeue), and probe slot is released.
  const concurrentClose = buildHarness({
    initialBreakerOpen: true,
    waitRowCount: 0,
  });
  assert.equal(await concurrentClose.defer(), true);
  const [main, probe] = concurrentClose.txs;
  const insertCall = main.find((q) =>
    q.sql.startsWith('INSERT INTO run_model_outage_waits'),
  );
  assert.ok(insertCall, 'guarded INSERT INTO run_model_outage_waits runs');
  assert.match(insertCall.sql, /b\.state <> 'closed'/);
  assert.match(insertCall.sql, /cb\.state <> 'closed'/);
  assert.ok(
    !main.some((q) =>
      /model_profile_circuit_breakers[\s\S]*FOR UPDATE/.test(q.sql),
    ),
    'never locks breaker row inside defer transaction',
  );
  assert.ok(
    main.some((q) => q.sql.startsWith("UPDATE jobs SET status='queued'")),
    'requeues job after releaseTaskForRequeue',
  );
  assert.equal(probe.length, 1);
  assert.match(
    probe[0].sql,
    /^UPDATE model_profile_circuit_breakers SET probe_task_id=NULL/,
  );
});

test('Coordinator.tick reconciles stale model outage waits before starting new held waits', async () => {
  const f = sessionFixture({ phase: 'execute', status: 'running' });
  const queries = [];
  f.coordinator.leases.recoverExpired = async () => {};
  const baseQuery = f.client.query.bind(f.client);
  f.client.query = async (sql, params = []) => {
    queries.push({ sql, params });
    if (
      sql.startsWith('UPDATE model_requests') ||
      sql.startsWith('UPDATE auth_profile_run_locks') ||
      sql.startsWith('UPDATE budget_reservations') ||
      sql.startsWith('UPDATE run_model_outage_waits')
    )
      return { rows: [], rowCount: 0 };
    if (sql.includes('FROM model_profile_circuit_breakers'))
      return { rows: [{ active: false }], rowCount: 1 };
    if (sql.startsWith('SELECT r.id FROM runs r'))
      return { rows: [], rowCount: 0 };
    return baseQuery(sql, params);
  };

  await f.coordinator.tick(f.run.projectId);

  const reconcileIdx = queries.findIndex((q) =>
    q.sql.startsWith('UPDATE run_model_outage_waits w'),
  );
  const startHeldIdx = queries.findIndex((q) =>
    q.sql.includes(
      "SELECT EXISTS (SELECT 1 FROM model_profile_circuit_breakers WHERE state <> 'closed') AS active",
    ),
  );
  assert.ok(reconcileIdx >= 0, 'tick runs stale outage-wait reconciliation');
  assert.ok(startHeldIdx > reconcileIdx, 'reconcile runs before startHeld');

  const reconcile = queries[reconcileIdx];
  assert.deepEqual(reconcile.params, [f.run.projectId]);
  assert.match(
    reconcile.sql,
    /SET waiting_since=NULL,exhausted_at=NULL,updated_at=clock_timestamp\(\)/,
  );
  assert.doesNotMatch(
    reconcile.sql,
    /waited_seconds/,
    'tick reconciliation never inflates waited_seconds with post-close idle time',
  );
  assert.match(
    reconcile.sql,
    /r\.status IN \('completed','cancelled','failed'\)/,
  );
  assert.match(
    reconcile.sql,
    /NOT EXISTS \([\s\S]*FROM model_profile_circuit_breakers b[\s\S]*b\.profile_id=w\.profile_id AND b\.state <> 'closed'/,
  );
});

test('Coordinator.finalize clears residual run_model_outage_waits on both completed and cancelled runs', async () => {
  for (const [reason, status, initialStatus] of [
    ['normal', 'completed', 'running'],
    ['user_cancel', 'cancelled', 'cancelling'],
  ]) {
    const f = sessionFixture({ phase: 'finalize', status: initialStatus });
    const waitUpdates = [];
    const baseQuery = f.client.query.bind(f.client);
    f.client.query = async (sql, params = []) => {
      if (sql.includes('LEFT JOIN final_valid_verdicts'))
        return { rows: [], rowCount: 0 };
      if (sql.startsWith('UPDATE auth_profile_run_locks'))
        return { rows: [], rowCount: 0 };
      if (sql.startsWith('UPDATE run_model_outage_waits')) {
        waitUpdates.push({ sql, params });
        return { rows: [], rowCount: 1 };
      }
      return baseQuery(sql, params);
    };
    f.coordinator.change = async (
      _client,
      current,
      nextStatus,
      nextPhase,
      nextReason,
      nextCompletion,
    ) => {
      Object.assign(f.run, {
        status: nextStatus,
        phase: nextPhase,
        terminationReason: nextReason,
        completion: nextCompletion,
        version: current.version + 1,
      });
      return f.run;
    };

    await f.coordinator.finalize(f.client, f.run, reason, status);

    assert.equal(
      waitUpdates.length,
      1,
      `finalize(${reason}, ${status}) clears run_model_outage_waits once`,
    );
    assert.match(
      waitUpdates[0].sql,
      /SET waiting_since=NULL,exhausted_at=NULL,updated_at=clock_timestamp\(\) WHERE project_id=\$1 AND run_id=\$2 AND waiting_since IS NOT NULL/,
    );
    assert.deepEqual(waitUpdates[0].params, [f.run.projectId, f.run.id]);
  }
});
