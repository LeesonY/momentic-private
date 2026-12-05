import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import { AuthOtpService, expirePrivateOtpInput } from '../dist/auth-otp.js';

function otpFixture() {
  const projectId = randomUUID();
  const runId = randomUUID();
  const taskId = randomUUID();
  const inputId = randomUUID();
  const sessionId = randomUUID();
  const input = parseContract('InputRequest', {
    id: inputId,
    runId,
    kind: 'one_time_code',
    status: 'pending',
    prompt: '输入本次登录验证码',
    expiresAt: new Date(Date.now() - 1000).toISOString(),
    version: 1,
  });
  const challenge = {
    input_id: inputId,
    project_id: projectId,
    run_id: runId,
    task_id: taskId,
    auth_session_id: sessionId,
    fencing_token: '1',
    context_version: 1,
    auth_epoch: 3,
    status: 'pending',
    expires_at: new Date(Date.now() - 1000),
    ciphertext: Buffer.from('ciphertext'),
    nonce: Buffer.from('nonce'),
    auth_tag: Buffer.from('tag'),
    key_version: 1,
  };
  const state = {
    input,
    challenge,
    events: [],
    run: { id: runId, projectId, terminationReason: null },
    job: {
      id: taskId,
      role: 'executor',
      document: { summary: 'auth' },
    },
  };
  const client = {
    async query(sql, params = []) {
      if (sql.includes('SELECT status,auth_epoch,fencing_token,expires_at'))
        return {
          rows: [
            {
              status: 'active',
              auth_epoch: 3,
              fencing_token: '1',
              expires_at: new Date(Date.now() + 60_000),
            },
          ],
        };
      if (sql.includes('SELECT document FROM input_requests'))
        return { rows: [{ document: state.input }] };
      if (sql.includes('SELECT * FROM auth_otp_challenges'))
        return { rows: [state.challenge] };
      if (sql.includes('SELECT a.status,a.auth_epoch,p.revoked'))
        return {
          rows: [{ status: 'initializing', auth_epoch: 3, revoked: false }],
        };
      if (sql.startsWith("UPDATE auth_otp_challenges SET status='expired'")) {
        if (['pending', 'submitted'].includes(state.challenge.status)) {
          Object.assign(state.challenge, {
            status: 'expired',
            ciphertext: null,
            nonce: null,
            auth_tag: null,
            key_version: null,
          });
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('UPDATE input_requests SET document=$4')) {
        if (state.input.status === 'pending') state.input = params[3];
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('SELECT event_seq FROM runs'))
        return { rows: [{ event_seq: '0' }] };
      if (sql.includes('INSERT INTO run_events')) {
        state.events.push({ type: params[3], payload: params[4] });
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unhandled OTP fixture query: ${sql}`);
    },
  };
  const coordinator = {
    tx: (work) => work(client),
    validateLease: async () => ({ job: state.job, run: state.run }),
  };
  return {
    state,
    client,
    service: new AuthOtpService(coordinator),
    scope: { projectId, workerId: 'worker-1' },
    proof: {
      taskId,
      fencingToken: 1,
      leaseToken: 'opaque-test-lease',
      contextVersion: 1,
    },
    sessionId,
  };
}

function resultOf(state, status) {
  return {
    status,
    inputStatus: state.input.status,
    challengeStatus: state.challenge.status,
    ciphertext: state.challenge.ciphertext,
    resolvedEvents: state.events.filter(
      (event) => event.type === 'input.resolved',
    ).length,
    runTerminationReason: state.run.terminationReason,
  };
}

test('private OTP poll expiry first remains task-scoped when the next tick observes it', async () => {
  const fixture = otpFixture();
  const polled = await fixture.service.consume(
    fixture.scope,
    fixture.proof,
    fixture.sessionId,
    fixture.state.input.id,
  );
  // The public row is no longer pending, so a subsequent generic tick has
  // nothing to promote to the run-level input_timeout path.
  assert.equal(fixture.state.input.status, 'expired');
  const afterTick = await expirePrivateOtpInput(
    fixture.client,
    fixture.scope.projectId,
    fixture.state.run.id,
    fixture.state.input,
  );
  assert.equal(afterTick, undefined);
  assert.deepEqual(resultOf(fixture.state, polled.status), {
    status: 'expired',
    inputStatus: 'expired',
    challengeStatus: 'expired',
    ciphertext: null,
    resolvedEvents: 1,
    runTerminationReason: null,
  });
});

test('tick expiry first is observed by the private poll with the same task-level result', async () => {
  const fixture = otpFixture();
  await expirePrivateOtpInput(
    fixture.client,
    fixture.scope.projectId,
    fixture.state.run.id,
    fixture.state.input,
  );
  const polled = await fixture.service.consume(
    fixture.scope,
    fixture.proof,
    fixture.sessionId,
    fixture.state.input.id,
  );
  assert.deepEqual(resultOf(fixture.state, polled.status), {
    status: 'expired',
    inputStatus: 'expired',
    challengeStatus: 'expired',
    ciphertext: null,
    resolvedEvents: 1,
    runTerminationReason: null,
  });
});
