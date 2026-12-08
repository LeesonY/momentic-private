import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import { AUTH_PROFILE_BREAKER_MESSAGE } from '@localqa/orchestrator';
import { Worker } from '../dist/index.js';
import { signInRetryable } from '../dist/auth-initialize-task.js';

const step = (action, status = 'succeeded') => ({
  action,
  slot: action === 'submit_auth' ? 'submit' : 'login_url',
  status,
  reasonCode: status === 'succeeded' ? 'OK' : 'FAILED',
});

test('signInRetryable: transient codes before any submit, without credential risk', () => {
  const base = { status: 'blocked', steps: [step('navigate_auth')] };
  for (const reasonCode of [
    'MODEL_TIMEOUT',
    'SERVICE_UNAVAILABLE',
    'RATE_LIMITED',
  ])
    assert.equal(signInRetryable({ ...base, reasonCode }), true, reasonCode);
  for (const reasonCode of [
    'AUTH_FAILED',
    'AGENT_LOGIN_BLOCKED',
    'AGENT_STEP_LIMIT',
    'TARGET_STALE',
  ])
    assert.equal(signInRetryable({ ...base, reasonCode }), false, reasonCode);
  assert.equal(
    signInRetryable({
      ...base,
      reasonCode: 'MODEL_TIMEOUT',
      steps: [
        step('navigate_auth'),
        step('fill_credential'),
        step('submit_auth'),
      ],
    }),
    false,
    'a submitted login is never replayed',
  );
  assert.equal(
    signInRetryable({
      ...base,
      reasonCode: 'MODEL_TIMEOUT',
      steps: [step('submit_auth', 'failed')],
    }),
    false,
    'even a failed submit grant may have reached the page',
  );
  assert.equal(
    signInRetryable({
      ...base,
      reasonCode: 'RATE_LIMITED',
      credentialRisk: true,
    }),
    false,
  );
  assert.equal(
    signInRetryable({
      ...base,
      reasonCode: 'RATE_LIMITED',
      detail: AUTH_PROFILE_BREAKER_MESSAGE,
    }),
    false,
  );
  assert.equal(
    signInRetryable({
      ...base,
      status: 'cancelled',
      reasonCode: 'MODEL_TIMEOUT',
    }),
    false,
  );
});

function makeRun(projectId, runId) {
  const profileId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  return parseContract('Run', {
    id: runId,
    projectId,
    creatorId: randomUUID(),
    targetUrl: 'https://fixture.test/orders',
    executionMode: 'smoke',
    status: 'running',
    phase: 'execute',
    completion: 'none',
    terminationReason: null,
    contextVersion: 1,
    version: 1,
    createdAt: '2026-12-06T18:00:00.000Z',
    updatedAt: '2026-12-06T18:00:00.000Z',
    effectiveConfig: {
      allowedOrigins: ['https://fixture.test'],
      actionPolicy: 'non_submitting',
      taskIntent: 'flow',
      writeScope: [],
      authProfileVersion: null,
      environmentVersion: null,
      knowledgeVersionIds: [],
      models: Object.fromEntries(
        ['coordinator', 'explorer', 'executor', 'reproducer', 'assertion'].map(
          (role) => [role, { profileId, version: 1 }],
        ),
      ),
      budget: {
        maxCases: 10,
        maxPages: 10,
        maxDepth: 2,
        maxActiveSeconds: 1800,
        maxActionsPerCase: 10,
        maxActions: 100,
        maxModelCalls: 100,
        maxReproductions: 3,
        concurrency: 2,
        maxTotalTokens: 500000,
      },
    },
    budgetUsed: {
      activeSeconds: 0,
      actions: 0,
      modelCalls: 0,
      reproductions: 0,
      totalTokens: 0,
    },
  });
}

async function signInFailure(t, { code, deferred = true, outage = false }) {
  const scratch = mkdtempSync(join(tmpdir(), 'localqa-signin-retry-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const projectId = randomUUID();
  const run = makeRun(projectId, randomUUID());
  const taskId = randomUUID();
  const calls = { signIn: [], outage: [], finish: [], stop: 0 };
  const { StorageError } = await import('@localqa/storage');
  const runtime = {
    async claim() {
      return {
        task: { id: taskId, runId: run.id, role: 'executor' },
        fencingToken: 1,
        leaseToken: 'tok',
        contextVersion: 1,
      };
    },
    async heartbeat() {
      return { cancelRequested: false };
    },
    async work() {
      return {
        stage: 'execute',
        task: { id: taskId, role: 'executor' },
        run,
        targetUrl: run.targetUrl,
        contextId: randomUUID(),
        tlsPolicy: 'strict',
        signIn: true,
        definition: parseContract('CaseDefinition', {
          id: randomUUID(),
          runId: run.id,
          projectId,
          version: 1,
          title: '需登录订单页检查',
          summary: '登录后检查订单',
          preconditions: [],
          outline: ['打开订单页'],
          criteria: [
            {
              id: 'orders_loaded',
              kind: 'semantic',
              description: '显示订单列表',
              sourceKind: 'user_spec',
              sourceRef: 'brief:1',
            },
          ],
        }),
      };
    },
    async authProfile() {
      throw new StorageError(code);
    },
    async deferModelOutage(_proof, failure) {
      calls.outage.push(failure.code);
      return outage;
    },
    async deferSignInRetry(_proof, failure) {
      calls.signIn.push(failure.code);
      return deferred;
    },
    async finish(_proof, result) {
      calls.finish.push(result);
    },
    async stop() {
      calls.stop += 1;
    },
  };
  const worker = new Worker({
    runtime,
    browser: { async close() {} },
    scratch,
    pollMs: 10,
    heartbeatMs: 5000,
  });
  assert.equal(await worker.once(), true);
  return calls;
}

test('a transient sign-in failure of a session executor is requeued, not reported blocked', async (t) => {
  for (const code of ['MODEL_TIMEOUT', 'RATE_LIMITED']) {
    const calls = await signInFailure(t, { code });
    assert.deepEqual(calls.signIn, [code]);
    assert.equal(calls.finish.length, 0, code);
    assert.equal(calls.stop, 0);
  }
  // SERVICE_UNAVAILABLE asks the model breaker first; a single 503 with the
  // breaker closed then takes the bounded sign-in retry.
  const unavailable = await signInFailure(t, { code: 'SERVICE_UNAVAILABLE' });
  assert.deepEqual(unavailable.outage, ['SERVICE_UNAVAILABLE']);
  assert.deepEqual(unavailable.signIn, ['SERVICE_UNAVAILABLE']);
  assert.equal(unavailable.finish.length, 0);
  const outage = await signInFailure(t, {
    code: 'SERVICE_UNAVAILABLE',
    outage: true,
  });
  assert.deepEqual(
    outage.signIn,
    [],
    'an open model breaker keeps its own deferral',
  );
});

test('a refused or ineligible sign-in retry keeps the ordinary blocked report', async (t) => {
  const refused = await signInFailure(t, {
    code: 'MODEL_TIMEOUT',
    deferred: false,
  });
  assert.deepEqual(refused.signIn, ['MODEL_TIMEOUT']);
  assert.equal(refused.finish.length, 1);
  assert.equal(refused.finish[0].signInFailure.reasonCode, 'MODEL_TIMEOUT');
  const permanent = await signInFailure(t, { code: 'AUTH_FAILED' });
  assert.deepEqual(permanent.signIn, []);
  assert.equal(permanent.finish.length, 1);
});
