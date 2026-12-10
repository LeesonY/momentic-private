// Bounded parallel sign-in admission for one agent/form account: up to
// KNOWN_GOOD_SIGN_IN_CONCURRENCY in flight while the profile version's latest
// finished sign-in succeeded, one at a time otherwise, none behind an open
// breaker, and exclusive_run unchanged. SQL-aware fixture, no PostgreSQL: the
// real races run in auth-login-breaker.pg.integration.mjs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  AUTH_PROFILE_BREAKER_MESSAGE,
  KNOWN_GOOD_SIGN_IN_CONCURRENCY,
  openAuthProfileLoginBreaker,
} from '../dist/auth-execution.js';
import { authProfileFixture } from './fixtures/auth-profile.mjs';

const T0 = Date.now() - 600_000;

/** n running executor tasks of one session run, each with its own proof. */
function admission({ sharingPolicy = 'shared_state', tasks = 4 } = {}) {
  const fixture = authProfileFixture();
  const { auth, coordinator, run } = fixture;
  const v1 = auth.versions.get(1);
  v1.document = { ...v1.document, sharingPolicy };
  coordinator.validateLease = async (_client, _scope, proof) => ({
    run,
    job: fixture.state.jobs.get(proof.taskId),
  });
  // One transaction at a time; a refused allocation rolls back its rows, as
  // PostgreSQL does. Interleaving itself is exercised only on PostgreSQL.
  const rawTx = coordinator.tx.bind(coordinator);
  let tail = Promise.resolve();
  coordinator.tx = async (work) => {
    const previous = tail;
    let release;
    tail = new Promise((resolve) => (release = resolve));
    await previous;
    const sessions = new Map(
      [...auth.sessions].map(([id, session]) => [id, { ...session }]),
    );
    const held = auth.heldSessionId;
    const breakers = new Set(auth.breakers);
    try {
      return await rawTx(work);
    } catch (error) {
      auth.sessions.clear();
      for (const [id, session] of sessions) auth.sessions.set(id, session);
      auth.heldSessionId = held;
      auth.breakers.clear();
      for (const key of breakers) auth.breakers.add(key);
      throw error;
    } finally {
      release();
    }
  };
  const proofs = [];
  for (let i = 0; i < tasks; i += 1) {
    const job = fixture.addJob(null, {
      role: 'executor',
      stage: 'execute',
      status: 'running',
    });
    proofs.push(structuredClone(fixture.bindTask(job)));
  }
  const allocate = (proof) =>
    coordinator.allocateAuthSession(fixture.scope, proof);
  return { fixture, proofs, allocate };
}

/** A finished sign-in of an earlier task for the profile version. */
function finished(fixture, endReason, minutesAfterT0, version = 1) {
  const id = randomUUID();
  fixture.auth.sessions.set(id, {
    id,
    project_id: fixture.run.projectId,
    run_id: fixture.run.id,
    task_id: randomUUID(),
    worker_id: 'earlier-worker',
    fencing_token: '1',
    context_version: fixture.run.contextVersion,
    context_id: randomUUID(),
    auth_profile_id: fixture.auth.profileId,
    auth_profile_version: version,
    auth_epoch: 1,
    purpose: 'initializer',
    status: 'ended',
    end_reason: endReason,
    ended_at: new Date(T0 + minutesAfterT0 * 60_000),
    expires_at: new Date(T0),
  });
}

const settle = (promises) => Promise.allSettled(promises);
const admitted = (results) =>
  results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
const contended = (results) =>
  results.filter(
    (r) =>
      r.status === 'rejected' &&
      r.reason.code === 'RATE_LIMITED' &&
      r.reason.message !== AUTH_PROFILE_BREAKER_MESSAGE,
  ).length;
const inFlight = (fixture) =>
  [...fixture.auth.sessions.values()].filter((s) =>
    ['allocated', 'active'].includes(s.status),
  );
const sessionsOf = (fixture, proof) =>
  [...fixture.auth.sessions.values()].filter((s) => s.task_id === proof.taskId)
    .length;
const end = (fixture, binding, reason) =>
  Object.assign(fixture.auth.sessions.get(binding.sessionId), {
    status: 'ended',
    end_reason: reason,
    ended_at: new Date(),
  });

test('the known-good sign-in concurrency is 3', () => {
  assert.equal(KNOWN_GOOD_SIGN_IN_CONCURRENCY, 3);
});

test('known-good account: up to 3 sign-ins in flight, the 4th is refused as contention until a slot frees', async () => {
  const { fixture, proofs, allocate } = admission({ tasks: 5 });
  finished(fixture, 'failed', 1);
  finished(fixture, 'signed_in', 2);
  const results = await settle(proofs.slice(0, 4).map(allocate));
  const won = admitted(results);
  assert.equal(won.length, 3);
  assert.equal(contended(results), 1);
  assert.equal(inFlight(fixture).length, 3);
  const loser = proofs
    .slice(0, 4)
    .find((proof) => !won.some((b) => b.taskId === proof.taskId));
  // No session under the refused fence: sign-in-retry reads this as
  // contention and requeues the task after SIGN_IN_CONTENTION_RETRY_SECONDS.
  assert.equal(sessionsOf(fixture, loser), 0);
  // Parallel admissions never take the single-flight run lock.
  assert.equal(fixture.auth.heldSessionId, null);
  // Every decision was taken under the same per-account admission lock.
  assert.deepEqual(
    [...new Set(fixture.auth.admissionLocks)],
    [`auth-sign-in:${fixture.run.projectId}:${fixture.auth.profileId}`],
  );
  assert.equal(fixture.auth.admissionLocks.length, 4);

  // An admitted task retrying its allocation keeps its own slot.
  const again = await allocate(
    proofs.find((proof) => proof.taskId === won[0].taskId),
  );
  assert.equal(again.sessionId, won[0].sessionId);

  // A 5th task is still refused; once one sign-in succeeds the refused one
  // gets the freed slot.
  await assert.rejects(allocate(proofs[4]), { code: 'RATE_LIMITED' });
  end(fixture, won[0], 'signed_in');
  const late = await allocate(loser);
  assert.equal(late.taskId, loser.taskId);
  assert.equal(inFlight(fixture).length, 3);
  assert.equal(fixture.auth.heldSessionId, null);
});

test('active FIFO honors spare known-good slots instead of blocking behind every earlier ticket', async () => {
  const { fixture, proofs, allocate } = admission({ tasks: 4 });
  finished(fixture, 'signed_in', 1);
  const holder = await allocate(proofs[0]);
  const firstTicketJob = fixture.state.jobs.get(proofs[1].taskId);
  firstTicketJob.result.signInRetry = {
    lastCode: 'RATE_LIMITED',
    source: 'contention',
    contentionSince: new Date(Date.now() - 60_000).toISOString(),
    queuePosition: 1,
    contentionAvailableAt: new Date().toISOString(),
    admittedAt: null,
  };

  fixture.auth.queueAhead = 1;
  const oneAhead = await allocate(proofs[1]);
  assert.equal(oneAhead.taskId, proofs[1].taskId);
  assert.equal(
    typeof fixture.state.jobs.get(proofs[1].taskId).result.signInRetry
      .admittedAt,
    'string',
  );
  end(fixture, oneAhead, 'model_transient');

  fixture.state.jobs.get(proofs[2].taskId).result.signInRetry = {
    lastCode: 'RATE_LIMITED',
    source: 'contention',
    contentionSince: new Date(Date.now() - 30_000).toISOString(),
    queuePosition: 2,
    contentionAvailableAt: new Date().toISOString(),
    admittedAt: null,
  };
  fixture.auth.queueAhead = 2;
  await assert.rejects(allocate(proofs[3]), { code: 'RATE_LIMITED' });
  assert.equal(inFlight(fixture).length, 1);
  assert.equal(sessionsOf(fixture, proofs[3]), 0);
  assert.ok(fixture.auth.sessions.has(holder.sessionId));
});

test('a ticket past its allowance is still refused as contention, never as a rejected account', async () => {
  const { fixture, proofs, allocate } = admission({ tasks: 4 });
  finished(fixture, 'signed_in', 1);
  const holders = await Promise.all(proofs.slice(0, 3).map(allocate));
  const expiredJob = fixture.state.jobs.get(proofs[3].taskId);
  expiredJob.result.signInRetry = {
    lastCode: 'RATE_LIMITED',
    source: 'contention',
    contentionSince: new Date(Date.now() - 61 * 60_000).toISOString(),
    queuePosition: 1,
    contentionAvailableAt: new Date().toISOString(),
    admittedAt: null,
  };
  await assert.rejects(allocate(proofs[3]), { code: 'RATE_LIMITED' });
  assert.equal(inFlight(fixture).length, 3);
  assert.equal(sessionsOf(fixture, proofs[3]), 0);
  assert.equal(holders.length, 3);
});

test('after a failed attempt only one sign-in runs, until one succeeds again', async () => {
  const { fixture, proofs, allocate } = admission({ tasks: 3 });
  finished(fixture, 'signed_in', 1);
  finished(fixture, 'failed', 2);
  const results = await settle(proofs.slice(0, 2).map(allocate));
  const [winner] = admitted(results);
  assert.equal(admitted(results).length, 1);
  assert.equal(contended(results), 1);
  // The single-flight run lock is taken exactly as before.
  assert.equal(fixture.auth.heldSessionId, winner.sessionId);

  // The lone attempt succeeds (shared_state releases its lock on success):
  // the account is known-good again and the other two run side by side.
  end(fixture, winner, 'signed_in');
  fixture.auth.heldSessionId = null;
  const rest = proofs.filter((proof) => proof.taskId !== winner.taskId);
  const next = await settle(rest.map(allocate));
  assert.equal(admitted(next).length, 2);
  assert.equal(fixture.auth.heldSessionId, null);
});

test('any latest outcome other than signed_in admits one at a time', async () => {
  for (const reason of [
    'failed',
    'credentials_invalid',
    'cancelled',
    'interrupted',
    'task_finished',
  ]) {
    const { fixture, proofs, allocate } = admission({ tasks: 3 });
    finished(fixture, 'signed_in', 1);
    finished(fixture, reason, 2);
    const results = await settle(proofs.map(allocate));
    assert.equal(admitted(results).length, 1, reason);
    assert.equal(contended(results), 2, reason);
  }
});

test('unknown account (no finished sign-in of this version) admits one at a time', async () => {
  // No history at all.
  const fresh = admission({ tasks: 2 });
  let results = await settle(fresh.proofs.map(fresh.allocate));
  assert.equal(admitted(results).length, 1);
  assert.equal(contended(results), 1);
  // An attempt still in flight is not history: the next one waits.
  const [first] = admitted(results);
  assert.equal(fresh.fixture.auth.heldSessionId, first.sessionId);

  // A success of version 1 says nothing about version 2.
  const bumped = admission({ tasks: 3 });
  finished(bumped.fixture, 'signed_in', 1, 1);
  const old = bumped.fixture.auth.versions.get(1);
  bumped.fixture.auth.head = 2;
  bumped.fixture.auth.versions.set(2, {
    ...old,
    document: { ...old.document, version: 2 },
    secret_id: randomUUID(),
  });
  results = await settle(bumped.proofs.map(bumped.allocate));
  assert.equal(admitted(results).length, 1);
  assert.equal(admitted(results)[0].profileVersion, 2);
  assert.equal(contended(results), 2);
});

test('an open breaker admits none, and a parallel attempt that fails on credentials stops the others', async () => {
  const blocked = admission({ tasks: 3 });
  finished(blocked.fixture, 'signed_in', 1);
  await openAuthProfileLoginBreaker(blocked.fixture.client, {
    projectId: blocked.fixture.run.projectId,
    profileId: blocked.fixture.auth.profileId,
    version: 1,
    sessionId: randomUUID(),
  });
  const results = await settle(blocked.proofs.map(blocked.allocate));
  assert.equal(admitted(results).length, 0);
  assert.ok(
    results.every(
      (r) =>
        r.status === 'rejected' &&
        r.reason.code === 'RATE_LIMITED' &&
        r.reason.message === AUTH_PROFILE_BREAKER_MESSAGE,
    ),
  );
  assert.equal(inFlight(blocked.fixture).length, 0);

  // Three run in parallel; one is refused for its credentials.
  const { fixture, proofs, allocate } = admission({ tasks: 4 });
  finished(fixture, 'signed_in', 1);
  const won = admitted(await settle(proofs.slice(0, 3).map(allocate)));
  assert.equal(won.length, 3);
  const failing = proofs.find((proof) => proof.taskId === won[0].taskId);
  fixture.auth.sessions.get(won[0].sessionId).status = 'active';
  fixture.auth.scope.status = 'initializing';
  await fixture.coordinator.endAuthSession(
    fixture.scope,
    failing,
    won[0].sessionId,
    'credentials_invalid',
  );
  assert.equal(fixture.auth.breakers.size, 1);
  // A sibling still allocated is refused on its next admission check, and
  // a new task never gets a session.
  const sibling = proofs.find((proof) => proof.taskId === won[1].taskId);
  await assert.rejects(
    allocate(sibling),
    (error) => error.message === AUTH_PROFILE_BREAKER_MESSAGE,
  );
  await assert.rejects(
    allocate(proofs[3]),
    (error) => error.message === AUTH_PROFILE_BREAKER_MESSAGE,
  );
  assert.equal(sessionsOf(fixture, proofs[3]), 0);
});

test('exclusive_run keeps one sign-in at a time under its run lock, even when known-good', async () => {
  const { fixture, proofs, allocate } = admission({
    sharingPolicy: 'exclusive_run',
    tasks: 3,
  });
  finished(fixture, 'signed_in', 1);
  const results = await settle(proofs.map(allocate));
  const won = admitted(results);
  assert.equal(won.length, 1);
  assert.equal(contended(results), 2);
  assert.equal(fixture.auth.heldSessionId, won[0].sessionId);
  // The account mutex serializes ticket assignment but does not weaken the
  // exclusive run lock or its single-in-flight admission rule.
  assert.equal(fixture.auth.admissionLocks.length, proofs.length);
});
