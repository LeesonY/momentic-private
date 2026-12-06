import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  BoundModel,
  CIRCUIT_FAILURE_THRESHOLD,
  MAX_FINALIZER_OUTAGE_DEFERRALS,
  checkModelCircuitAdmission,
  circuitVerdict,
  createWorkerModelOptions,
  deferTaskForModelOutage,
  newCircuitObservation,
  observeProviderFailure,
  observeProviderResponse,
} from '../dist/index.js';
import { sessionFixture } from './fixtures/session.mjs';

test('only a 5xx or a failed connection is an outage; any 2xx or non-429 4xx proves the provider is up', () => {
  const verdictOf = (steps, errorCode) => {
    const observation = newCircuitObservation();
    for (const step of steps)
      if (typeof step === 'number') observeProviderResponse(observation, step);
      else observeProviderFailure(observation, step);
    return circuitVerdict({ errorCode }, observation);
  };
  assert.equal(verdictOf([503], 'SERVICE_UNAVAILABLE'), 'outage');
  assert.equal(verdictOf([502], 'SERVICE_UNAVAILABLE'), 'outage');
  assert.equal(
    verdictOf(['SERVICE_UNAVAILABLE'], 'SERVICE_UNAVAILABLE'),
    'outage',
  );
  assert.equal(verdictOf(['MODEL_TIMEOUT'], 'MODEL_TIMEOUT'), 'none');
  assert.equal(verdictOf(['CANCELLED'], 'CANCELLED'), 'none');
  assert.equal(verdictOf([429, 429, 429], 'RATE_LIMITED'), 'none');
  assert.equal(verdictOf([], 'BUDGET_EXCEEDED'), 'none');
  assert.equal(verdictOf([200], null), 'alive');
  assert.equal(verdictOf([400], 'VALIDATION_ERROR'), 'alive');
  assert.equal(verdictOf([402], 'MODEL_BILLING_REQUIRED'), 'alive');
  // A repair call that hit 503 after a 200 still proved the provider is up.
  assert.equal(verdictOf([200, 503], 'SERVICE_UNAVAILABLE'), 'alive');
  // 429 retries that end in a 503: the last attempt decides.
  assert.equal(verdictOf([429, 503], 'SERVICE_UNAVAILABLE'), 'outage');
  assert.equal(verdictOf([503, 429], 'RATE_LIMITED'), 'none');
});

test('admission: closed passes without a write; cooling or probed by another refuses; the probe lease covers the call deadline', async () => {
  const calls = [];
  const clientFor = (row, acquired = 1) => ({
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.startsWith('SELECT state'))
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      return {
        rows: acquired ? [{ profile_id: params[0] }] : [],
        rowCount: acquired,
      };
    },
  });
  const profileId = randomUUID(),
    taskId = randomUUID();
  assert.deepEqual(
    await checkModelCircuitAdmission(clientFor(null), profileId, taskId, 150),
    { allowed: true, probe: false },
  );
  assert.deepEqual(
    await checkModelCircuitAdmission(
      clientFor({ state: 'closed', cooling: false, probed_by_other: false }),
      profileId,
      taskId,
      150,
    ),
    { allowed: true, probe: false },
  );
  assert.equal(calls.filter((call) => call.sql.startsWith('UPDATE')).length, 0);
  assert.deepEqual(
    await checkModelCircuitAdmission(
      clientFor({ state: 'open', cooling: true, probed_by_other: false }),
      profileId,
      taskId,
      150,
    ),
    { allowed: false, probe: false },
  );
  assert.deepEqual(
    await checkModelCircuitAdmission(
      clientFor({ state: 'half_open', cooling: false, probed_by_other: true }),
      profileId,
      taskId,
      150,
    ),
    { allowed: false, probe: false },
  );
  assert.deepEqual(
    await checkModelCircuitAdmission(
      clientFor({ state: 'open', cooling: false, probed_by_other: false }, 0),
      profileId,
      taskId,
      150,
    ),
    { allowed: false, probe: false },
  );
  calls.length = 0;
  assert.deepEqual(
    await checkModelCircuitAdmission(
      clientFor({ state: 'open', cooling: false, probed_by_other: false }),
      profileId,
      taskId,
      149.2,
    ),
    { allowed: true, probe: true },
  );
  const update = calls.find((call) => call.sql.startsWith('UPDATE'));
  assert.match(update.sql, /probe_task_id=\$2::uuid/);
  assert.deepEqual(update.params, [profileId, taskId, 150]);
});

function modelHarness({ breakerRow = null, statuses }) {
  const projectId = randomUUID(),
    runId = randomUUID(),
    taskId = randomUUID(),
    profileId = randomUUID();
  const doc = {
    id: profileId,
    version: 1,
    name: 'p10',
    endpoint: 'https://model.p10.test/v1',
    configuredModelId: 'p10-model',
    adapter: 'openai_compatible',
    dataBoundary: 'external',
    capabilities: {
      structuredOutput: true,
      nativeTools: true,
      imageInput: false,
    },
    responseFormat: 'json_object',
    status: 'ready',
  };
  const txs = [];
  let current = null;
  const client = {
    async query(sql, params = []) {
      current?.push(sql);
      if (sql.includes('FROM model_profile_versions'))
        return { rows: [{ document: doc }], rowCount: 1 };
      if (sql.startsWith('SELECT id FROM artifacts'))
        return { rows: [], rowCount: 0 };
      if (
        sql.startsWith('SELECT state,') &&
        sql.includes('model_profile_circuit_breakers')
      )
        return {
          rows: breakerRow ? [breakerRow] : [],
          rowCount: breakerRow ? 1 : 0,
        };
      if (
        sql.startsWith('UPDATE model_profile_circuit_breakers') &&
        sql.includes('RETURNING profile_id')
      )
        return { rows: [{ profile_id: params[0] }], rowCount: 1 };
      if (sql.startsWith('SELECT state,consecutive_failures'))
        return {
          rows: [
            {
              state: 'closed',
              consecutive_failures: 0,
              trip_count: 0,
              cooling: false,
            },
          ],
          rowCount: 1,
        };
      return { rows: [], rowCount: 0 };
    },
  };
  const job = {
    id: taskId,
    run_id: runId,
    role: 'executor',
    case_id: null,
    lease_until: new Date(Date.now() + 45_000),
  };
  const run = {
    id: runId,
    projectId,
    effectiveConfig: { models: { executor: { profileId, version: 1 } } },
  };
  const coordinator = {
    async tx(work) {
      const statements = [];
      txs.push(statements);
      const previous = current;
      current = statements;
      try {
        return await work(client);
      } finally {
        current = previous;
      }
    },
    async validateLease() {
      return { job, run };
    },
    async reserve(_client, _scope, _proof, _kind, amount, requestId) {
      return { id: randomUUID(), requestId, amount };
    },
    async settle() {},
  };
  let httpCalls = 0;
  const transport = async () => {
    const status = statuses[Math.min(httpCalls, statuses.length - 1)];
    httpCalls += 1;
    if (status === 'reset')
      throw Object.assign(new TypeError('fetch failed'), {
        cause: new Error('ECONNRESET'),
      });
    if (status !== 200) return new Response('{"error":"x"}', { status });
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: '{"done":true,"toolCalls":[]}' },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 6 },
      }),
      { status: 200 },
    );
  };
  const model = new BoundModel(
    coordinator,
    { projectId, workerId: 'w-p10' },
    createWorkerModelOptions({
      transport,
      load: async () => ({ document: doc, apiKey: 'test-key-not-logged' }),
    }),
  );
  const payload = {
    purpose: 'decide',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '观察当前页面。' }] },
    ],
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['done', 'toolCalls'],
      properties: { done: { type: 'boolean' }, toolCalls: { type: 'array' } },
    },
    maxOutputTokens: 256,
  };
  const proof = {
    taskId,
    leaseToken: 'tok',
    fencingToken: 1,
    contextVersion: 1,
  };
  const all = () => txs.flat();
  return {
    call: () => model.call(proof, 'executor', payload),
    txs,
    all,
    httpCalls: () => httpCalls,
  };
}

test('BoundModel: a 503 or a dropped connection is counted in its own transaction; 429 and timeouts are not', async () => {
  const outage = modelHarness({ statuses: [503] });
  const record = await outage.call();
  assert.equal(record.errorCode, 'SERVICE_UNAVAILABLE');
  const outageTx = outage.txs.find((statements) =>
    statements.some((sql) =>
      sql.startsWith('INSERT INTO model_profile_circuit_breakers(profile_id)'),
    ),
  );
  assert.ok(outageTx, 'outage recorded');
  assert.ok(
    outageTx.every(
      (sql) =>
        sql.includes('model_profile_circuit_breakers') ||
        sql.includes('audit_log'),
    ),
  );

  const reset = modelHarness({ statuses: ['reset'] });
  assert.equal((await reset.call()).errorCode, 'SERVICE_UNAVAILABLE');
  assert.ok(
    reset
      .all()
      .some((sql) =>
        sql.startsWith(
          'INSERT INTO model_profile_circuit_breakers(profile_id)',
        ),
      ),
  );

  const limited = modelHarness({ statuses: [429] });
  assert.equal((await limited.call()).errorCode, 'RATE_LIMITED');
  assert.equal(limited.httpCalls(), 3, 'gateway retried the 429 twice');
  assert.ok(
    !limited
      .all()
      .some((sql) =>
        /INSERT INTO model_profile_circuit_breakers|WITH previous AS/.test(sql),
      ),
  );
});

test('BoundModel: an answer resets the streak inside the lease re-check; an open breaker refuses without contacting the provider', async () => {
  const alive = modelHarness({ statuses: [200] });
  const ok = await alive.call();
  assert.equal(ok.requestResult, 'ok');
  const last = alive.txs.at(-1);
  assert.ok(
    last.some((sql) => sql.startsWith('WITH previous AS')),
    'reset runs in the finish transaction',
  );

  const refused = modelHarness({
    breakerRow: { state: 'open', cooling: true, probed_by_other: false },
    statuses: [200],
  });
  const blocked = await refused.call();
  assert.equal(blocked.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(blocked.providerCalls, 0);
  assert.equal(refused.httpCalls(), 0);
  assert.ok(
    !refused.all().some((sql) => sql.includes('INSERT INTO model_requests')),
  );
});

test('BoundModel: a probe that ends in 429 frees the slot without closing or re-opening the breaker', async () => {
  const probe = modelHarness({
    breakerRow: { state: 'open', cooling: false, probed_by_other: false },
    statuses: [429],
  });
  const record = await probe.call();
  assert.equal(record.errorCode, 'RATE_LIMITED');
  const statements = probe.all();
  assert.ok(
    statements.some((sql) =>
      sql.startsWith(
        'UPDATE model_profile_circuit_breakers SET probe_task_id=NULL',
      ),
    ),
  );
  assert.ok(
    !statements.some((sql) =>
      /INSERT INTO model_profile_circuit_breakers|WITH previous AS/.test(sql),
    ),
  );
});

function deferHarness({
  breaker = {
    profile_id: randomUUID(),
    cooldown_until: new Date(Date.now() + 60_000),
  },
  write = false,
  spent = false,
  role = 'executor',
  deferCount = 0,
} = {}) {
  const projectId = randomUUID(),
    runId = randomUUID(),
    taskId = randomUUID(),
    profileId = randomUUID();
  const txs = [];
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
      summary: role === 'finalizer' ? 'finalize' : 'execute',
      elapsedSeconds: 0,
    },
    result: deferCount ? { modelOutageWait: { deferCount } } : {},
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
  let current;
  const client = {
    async query(sql) {
      current.push(sql);
      if (
        sql.includes('FROM model_profile_circuit_breakers') &&
        sql.includes('ANY($1::uuid[])')
      )
        return { rows: breaker ? [breaker] : [], rowCount: breaker ? 1 : 0 };
      if (sql.includes('business_write_kind IS NOT NULL'))
        return { rows: write ? [{}] : [], rowCount: write ? 1 : 0 };
      if (sql.includes('FROM run_model_outage_waits'))
        return { rows: [{ spent }], rowCount: 1 };
      if (sql.startsWith('SELECT event_seq FROM runs'))
        return { rows: [{ event_seq: '1' }], rowCount: 1 };
      if (sql.startsWith('UPDATE jobs SET status='))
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
  const proof = {
    taskId,
    leaseToken: 'tok',
    fencingToken: 1,
    contextVersion: 1,
  };
  return {
    defer: (code = 'SERVICE_UNAVAILABLE') =>
      deferTaskForModelOutage(
        coordinator,
        { projectId, workerId: 'w' },
        proof,
        { code },
      ),
    txs,
  };
}

test('defer: only a confirmed outage pauses a task; single 503, timeout, rate limit, business write, spent run wait and finalizer cap keep the ordinary path', async () => {
  for (const code of [
    'MODEL_TIMEOUT',
    'RATE_LIMITED',
    'MODEL_BILLING_REQUIRED',
  ]) {
    const h = deferHarness();
    assert.equal(await h.defer(code), false);
    assert.equal(h.txs.length, 0);
  }
  assert.equal(
    await deferHarness({ breaker: null }).defer(),
    false,
    'breaker closed: a single 503',
  );
  assert.equal(await deferHarness({ write: true }).defer(), false);
  assert.equal(await deferHarness({ spent: true }).defer(), false);
  assert.equal(
    await deferHarness({
      role: 'finalizer',
      deferCount: MAX_FINALIZER_OUTAGE_DEFERRALS,
    }).defer(),
    false,
  );
  const h = deferHarness();
  assert.equal(await h.defer(), true);
  const [main, probe] = h.txs;
  assert.ok(
    !main.some((sql) =>
      /model_profile_circuit_breakers[\s\S]*FOR UPDATE/.test(sql),
    ),
    'no breaker row lock under the requeue',
  );
  assert.ok(
    !main.some((sql) =>
      sql.startsWith('UPDATE model_profile_circuit_breakers'),
    ),
  );
  assert.ok(
    main.some((sql) => sql.startsWith('INSERT INTO run_model_outage_waits')),
  );
  assert.ok(
    main.some((sql) => sql.startsWith("UPDATE jobs SET status='queued'")),
  );
  assert.equal(probe.length, 1);
  assert.match(
    probe[0],
    /^UPDATE model_profile_circuit_breakers SET probe_task_id=NULL/,
  );
  assert.ok(CIRCUIT_FAILURE_THRESHOLD >= 3);
});

test('Coordinator.finalize preserves completed status and deterministic summary when session already earned verdicts or explorations', async () => {
  // Case A: Session explored 3 pages (0 cases attempted yet) and stops on model_failure.
  const exploredFixture = sessionFixture({
    phase: 'plan',
    terminationReason: 'model_failure',
  });
  exploredFixture.state.session.exploredUrls = [
    'https://fixture.test/',
    'https://fixture.test/orders',
    'https://fixture.test/settings',
  ];
  exploredFixture.state.session.summary = '';
  const origExploreQuery = exploredFixture.client.query.bind(
    exploredFixture.client,
  );
  exploredFixture.client.query = async (sql, params = []) => {
    if (sql.includes('LEFT JOIN final_valid_verdicts')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith('UPDATE auth_profile_run_locks')) {
      return { rows: [], rowCount: 0 };
    }
    return origExploreQuery(sql, params);
  };
  exploredFixture.coordinator.change = async (
    _client,
    current,
    status,
    phase,
    reason,
    done,
  ) => {
    Object.assign(exploredFixture.run, {
      status,
      phase,
      terminationReason: reason,
      completion: done,
      version: current.version + 1,
    });
    return exploredFixture.run;
  };

  await exploredFixture.coordinator.finalize(
    exploredFixture.client,
    exploredFixture.run,
    'model_failure',
    'completed',
  );
  assert.equal(exploredFixture.run.status, 'completed');
  assert.equal(exploredFixture.run.completion, 'partial');
  assert.equal(exploredFixture.run.terminationReason, 'model_failure');
  assert.match(
    exploredFixture.state.session.summary,
    /已探索页面 3 个.*未覆盖的业务功能不得视为通过/,
  );

  // Case B: Session already executed cases (1 passed, 1 issue_found) and stops on model_failure without finalizer.
  const caseFixture = sessionFixture({
    phase: 'execute',
    terminationReason: 'model_failure',
  });
  caseFixture.addCase('passed');
  const buggy = caseFixture.addCase('issue_found');
  caseFixture.addFinding(buggy);
  caseFixture.state.session.summary = '';
  const origCaseQuery = caseFixture.client.query.bind(caseFixture.client);
  caseFixture.client.query = async (sql, params = []) => {
    if (sql.includes('LEFT JOIN final_valid_verdicts')) {
      return {
        rows: [
          { id: randomUUID(), status: 'passed', started: true },
          { id: buggy.definition.id, status: 'issue_found', started: true },
        ],
        rowCount: 2,
      };
    }
    if (sql.startsWith('UPDATE auth_profile_run_locks')) {
      return { rows: [], rowCount: 0 };
    }
    return origCaseQuery(sql, params);
  };
  caseFixture.coordinator.change = async (
    _client,
    current,
    status,
    phase,
    reason,
    done,
  ) => {
    Object.assign(caseFixture.run, {
      status,
      phase,
      terminationReason: reason,
      completion: done,
      version: current.version + 1,
    });
    return caseFixture.run;
  };

  await caseFixture.coordinator.finalize(
    caseFixture.client,
    caseFixture.run,
    'model_failure',
    'completed',
  );
  assert.equal(caseFixture.run.status, 'completed');
  assert.equal(caseFixture.run.completion, 'partial');
  assert.match(
    caseFixture.state.session.summary,
    /已执行用例 2\/2 条（通过 1、发现问题 1.*记录缺陷 1 项/,
  );
});

test('Coordinator.finalize still fails a model_failure run with no progress, even in phase finalize', async () => {
  const fixture = sessionFixture({
    phase: 'finalize',
    terminationReason: 'model_failure',
  });
  fixture.state.session.exploredUrls = [];
  fixture.state.session.summary = '';
  const baseQuery = fixture.client.query.bind(fixture.client);
  fixture.client.query = async (sql, params = []) => {
    if (sql.includes('LEFT JOIN final_valid_verdicts'))
      return { rows: [], rowCount: 0 };
    if (sql.startsWith('UPDATE auth_profile_run_locks'))
      return { rows: [], rowCount: 0 };
    return baseQuery(sql, params);
  };
  fixture.coordinator.change = async (
    _client,
    current,
    status,
    phase,
    reason,
    done,
  ) => {
    Object.assign(fixture.run, {
      status,
      phase,
      terminationReason: reason,
      completion: done,
      version: current.version + 1,
    });
    return fixture.run;
  };
  await fixture.coordinator.finalize(
    fixture.client,
    fixture.run,
    'model_failure',
    'completed',
  );
  assert.equal(fixture.run.status, 'failed');
  assert.equal(fixture.run.completion, 'none');
});
