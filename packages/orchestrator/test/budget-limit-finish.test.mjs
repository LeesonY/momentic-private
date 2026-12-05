import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sessionFixture } from './fixtures/session.mjs';

function fixtureFor(role, stage) {
  const fixture = sessionFixture();
  fixture.run.terminationReason = 'budget_limit';
  fixture.run.budgetUsed.activeSeconds =
    fixture.run.effectiveConfig.budget.maxActiveSeconds;
  const job = fixture.addJob(null, { role, stage, status: 'running' });
  const scope = { projectId: fixture.run.projectId, workerId: job.worker_id };
  const proof = {
    taskId: job.id,
    leaseToken: 'fixture-lease',
    fencingToken: Number(job.fencing_token),
    contextVersion: fixture.run.contextVersion,
  };
  const rows = (value = []) => ({ rows: value, rowCount: value.length });
  const query = fixture.client.query.bind(fixture.client);
  fixture.client.query = async (sql, params = []) => {
    if (sql.includes('SELECT j.* FROM jobs j JOIN task_leases')) {
      if (sql.includes('l.token_hash=$3')) return rows();
      if (sql.includes('l.token_hash=$5')) return rows([{ ...job }]);
    }
    if (sql.includes('l.lease_until>clock_timestamp() AS active'))
      return rows([{ active: true, now: new Date() }]);
    if (sql.includes('SELECT 1 FROM action_intents')) return rows();
    if (sql.startsWith("UPDATE jobs SET status='succeeded'"))
      return rows([{ started_at: new Date(), finished_at: new Date() }]);
    if (sql.startsWith('UPDATE task_leases SET released_at=')) return rows();
    return query(sql, params);
  };

  delete fixture.coordinator.validateLease;
  fixture.coordinator.inReproductionGrace = async () => false;
  fixture.coordinator.sessions.read = async () => null;
  fixture.coordinator.pulse = async () => {};
  fixture.coordinator.releaseSlots = async () => {};
  fixture.coordinator.authImportService.endTask = async () => null;
  fixture.coordinator.authExecution.endTaskSignIn = async () => {};
  return { fixture, job, scope, proof };
}

for (const [role, stage] of [
  ['executor', 'recover'],
  ['finalizer', 'finalize'],
]) {
  test(`an existing ${stage} lease can finish after budget_limit without heartbeat exemption`, async () => {
    const { fixture, job, scope, proof } = fixtureFor(role, stage);
    await fixture.coordinator.finish(scope, proof, { stage });
    assert.ok(
      fixture.state.events.some(
        (event) => event.type === 'task.updated' && event.payload.id === job.id,
      ),
    );
  });
}

test('budget_limit still rejects an ordinary executor finish', async () => {
  const { fixture, scope, proof } = fixtureFor('executor', 'execute');
  await assert.rejects(
    fixture.coordinator.finish(scope, proof, { stage: 'execute' }),
    { code: 'BUDGET_EXCEEDED' },
  );
});

test('budget_limit rejects new model reservations and requests heartbeat cancellation without extending the lease', async () => {
  const reserved = fixtureFor('executor', 'execute');
  await assert.rejects(
    reserved.fixture.coordinator.reserve(
      reserved.fixture.client,
      reserved.scope,
      reserved.proof,
      'model',
      { modelCalls: 1 },
    ),
    { code: 'BUDGET_EXCEEDED' },
  );

  const { fixture, job, scope, proof } = fixtureFor('executor', 'recover');

  const rows = (value = []) => ({ rows: value, rowCount: value.length });
  const query = fixture.client.query.bind(fixture.client);
  let leaseExtended = false;
  fixture.client.query = async (sql, params = []) => {
    if (sql.includes('AS lease_active FROM jobs j JOIN runs r'))
      return rows([
        {
          ...job,
          lease_until: new Date(Date.now() + 30_000),
          lease_active: true,
        },
      ]);
    if (
      sql.includes('SELECT context_version,status,termination_reason FROM runs')
    )
      return rows([
        {
          context_version: fixture.run.contextVersion,
          status: 'running',
          termination_reason: 'budget_limit',
        },
      ]);
    if (sql.startsWith('UPDATE jobs SET lease_until=')) {
      leaseExtended = true;
      return rows([{ lease_until: new Date(Date.now() + 45_000) }]);
    }
    return query(sql, params);
  };
  fixture.coordinator.leases.db = {
    actor: (_actor, work) => work(fixture.client),
  };
  const heartbeat = await fixture.coordinator.leases.heartbeat(
    scope,
    proof,
    45,
  );
  assert.equal(heartbeat.cancelRequested, true);
  assert.equal(leaseExtended, false);
});
