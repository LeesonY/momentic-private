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
  markModelCircuitAlive,
  newCircuitObservation,
  observeProviderFailure,
  observeProviderResponse,
  RuntimeClient,
} from '../dist/index.js';
import { PROMPT_VERSION } from '@localqa/agents';
import { sessionFixture } from './fixtures/session.mjs';

test('the final provider result controls the logical circuit verdict, including HTTP-200 embedded errors', () => {
  const verdictOf = (steps, errorCode = null) => {
    const observation = newCircuitObservation();
    for (const step of steps) {
      if (typeof step === 'number') observeProviderFailure(observation, step);
      else if (typeof step === 'object')
        observeProviderResponse(observation, step.httpStatus, step.errorCode);
      else observeProviderFailure(observation, step);
    }
    return circuitVerdict({ errorCode }, observation);
  };
  assert.equal(
    verdictOf(
      [{ httpStatus: 503, errorCode: 'SERVICE_UNAVAILABLE' }],
      'SERVICE_UNAVAILABLE',
    ),
    'outage',
  );
  assert.equal(
    verdictOf(
      [{ httpStatus: 502, errorCode: 'SERVICE_UNAVAILABLE' }],
      'SERVICE_UNAVAILABLE',
    ),
    'outage',
  );
  assert.equal(
    verdictOf([{ httpStatus: 503, errorCode: null }], 'SERVICE_UNAVAILABLE'),
    'outage',
  );
  assert.equal(
    verdictOf(['SERVICE_UNAVAILABLE'], 'SERVICE_UNAVAILABLE'),
    'outage',
  );
  assert.equal(verdictOf(['MODEL_TIMEOUT'], 'MODEL_TIMEOUT'), 'none');
  assert.equal(verdictOf(['CANCELLED'], 'CANCELLED'), 'none');
  assert.equal(
    verdictOf(
      [
        { httpStatus: 429, errorCode: 'RATE_LIMITED' },
        { httpStatus: 429, errorCode: 'RATE_LIMITED' },
      ],
      'RATE_LIMITED',
    ),
    'none',
  );
  assert.equal(verdictOf([], 'BUDGET_EXCEEDED'), 'none');
  assert.equal(verdictOf([{ httpStatus: 200, errorCode: null }]), 'alive');
  assert.equal(verdictOf([{ httpStatus: 400, errorCode: null }]), 'alive');
  assert.equal(
    verdictOf(
      [{ httpStatus: 400, errorCode: 'VALIDATION_ERROR' }],
      'VALIDATION_ERROR',
    ),
    'none',
  );
  assert.equal(
    verdictOf(
      [{ httpStatus: 402, errorCode: 'MODEL_BILLING_REQUIRED' }],
      'MODEL_BILLING_REQUIRED',
    ),
    'none',
  );
  assert.equal(
    verdictOf(
      [{ httpStatus: 200, errorCode: 'SERVICE_UNAVAILABLE' }],
      'SERVICE_UNAVAILABLE',
    ),
    'outage',
  );
  // Earlier provider attempts cannot override the final response after schema repair.
  assert.equal(
    verdictOf(
      [
        { httpStatus: 200, errorCode: null },
        { httpStatus: 503, errorCode: 'SERVICE_UNAVAILABLE' },
      ],
      'SERVICE_UNAVAILABLE',
    ),
    'outage',
  );
  assert.equal(
    verdictOf(
      [
        { httpStatus: 503, errorCode: 'SERVICE_UNAVAILABLE' },
        { httpStatus: 200, errorCode: null },
      ],
      null,
    ),
    'alive',
  );
});

test('admission: closed passes without a write; cooling or probed by another refuses; the probe lease covers the call deadline', async () => {
  const calls = [];
  const clientFor = (row, acquired = 1) => ({
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.startsWith('SELECT clock_timestamp() AS admitted_at'))
        return {
          rows: [
            {
              ...(row ?? { state: null, cooling: null, probed_by_other: null }),
              admitted_at: new Date('2026-01-01T00:00:00.000Z'),
            },
          ],
          rowCount: 1,
        };
      return {
        rows: acquired ? [{ profile_id: params[0] }] : [],
        rowCount: acquired,
      };
    },
  });
  const profileId = randomUUID(),
    taskId = randomUUID();
  const legacyClient = {
    async query() {
      return { rows: [] };
    },
  };
  const fallbackAdmission = await checkModelCircuitAdmission(
    legacyClient,
    profileId,
    taskId,
    150,
  );
  assert.equal(fallbackAdmission.allowed, true);
  assert.equal(fallbackAdmission.probe, false);
  assert.ok(fallbackAdmission.admittedAt instanceof Date);
  const missing = await checkModelCircuitAdmission(
    clientFor(null),
    profileId,
    taskId,
    150,
  );
  assert.equal(missing.allowed, true);
  assert.equal(missing.probe, false);
  assert.ok(missing.admittedAt instanceof Date);
  const closed = await checkModelCircuitAdmission(
    clientFor({ state: 'closed', cooling: false, probed_by_other: false }),
    profileId,
    taskId,
    150,
  );
  assert.equal(closed.allowed, true);
  assert.equal(closed.probe, false);
  assert.deepEqual(closed.admittedAt, new Date('2026-01-01T00:00:00.000Z'));
  assert.equal(calls.filter((call) => call.sql.startsWith('UPDATE')).length, 0);
  assert.equal(
    (
      await checkModelCircuitAdmission(
        clientFor({ state: 'open', cooling: true, probed_by_other: false }),
        profileId,
        taskId,
        150,
      )
    ).allowed,
    false,
  );
  assert.equal(
    (
      await checkModelCircuitAdmission(
        clientFor({
          state: 'half_open',
          cooling: false,
          probed_by_other: true,
        }),
        profileId,
        taskId,
        150,
      )
    ).allowed,
    false,
  );
  assert.equal(
    (
      await checkModelCircuitAdmission(
        clientFor({ state: 'open', cooling: false, probed_by_other: false }, 0),
        profileId,
        taskId,
        150,
      )
    ).allowed,
    false,
  );
  calls.length = 0;
  const acquired = await checkModelCircuitAdmission(
    clientFor({ state: 'open', cooling: false, probed_by_other: false }),
    profileId,
    taskId,
    149.2,
  );
  assert.equal(acquired.allowed, true);
  assert.equal(acquired.probe, true);
  const update = calls.find((call) => call.sql.startsWith('UPDATE'));
  assert.match(update.sql, /probe_task_id=\$2::uuid/);
  assert.deepEqual(update.params, [profileId, taskId, 150]);
});

test('alive updates cannot close a newer open trip unless this was its admitted half-open probe', async () => {
  const statements = [];
  const client = {
    async query(sql, params) {
      statements.push({ sql, params });
      return { rows: [], rowCount: 0 };
    },
  };
  const admittedAt = new Date('2026-01-01T00:00:00.000Z');
  const base = {
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    profileId: randomUUID(),
    admittedAt,
  };
  await markModelCircuitAlive(client, { ...base, probe: false });
  await markModelCircuitAlive(client, { ...base, probe: true });
  const [stale, probe] = statements;
  assert.match(stale.sql, /state='half_open' AND probe_task_id=\$3::uuid/);
  assert.match(stale.sql, /\$4::boolean/);
  assert.match(stale.sql, /\$5::timestamptz > opened_at/);
  assert.deepEqual(stale.params.slice(2), [base.taskId, false, admittedAt]);
  assert.deepEqual(probe.params.slice(2), [base.taskId, true, admittedAt]);
});

function modelHarness({
  breakerRow = null,
  statuses,
  outputs = [],
  sseEmbeddedError = false,
  sseEmbeddedStatus,
  sseEmbeddedErrorAfterContent = false,
  jobRole = 'executor',
  stage = 'execute',
  role = 'executor',
  purpose = 'decide',
  text = '观察当前页面。',
  contextWindowTokens,
  profileMaxOutputTokens,
  maxOutputTokens = 256,
}) {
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
    ...(contextWindowTokens ? { contextWindowTokens } : {}),
    ...(profileMaxOutputTokens
      ? { maxOutputTokens: profileMaxOutputTokens }
      : {}),
  };
  const txs = [];
  const reservations = [];
  const settlements = [];
  const queryCalls = [];
  let current = null;
  const client = {
    async query(sql, params = []) {
      queryCalls.push({ sql, params });
      current?.push(sql);
      if (sql.startsWith('UPDATE jobs SET result=')) {
        assert.equal(params[0], taskId);
        Object.assign(job.result, params[1]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM model_profile_versions'))
        return { rows: [{ document: doc }], rowCount: 1 };
      if (sql.startsWith('SELECT clock_timestamp() AS admitted_at'))
        return {
          rows: [
            {
              ...(breakerRow ?? {
                state: null,
                cooling: null,
                probed_by_other: null,
              }),
              admitted_at: new Date(),
            },
          ],
          rowCount: 1,
        };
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
    role: jobRole,
    document: { summary: stage },
    result: { stage },
    case_id: null,
    lease_until: new Date(Date.now() + 45_000),
  };
  const run = {
    id: runId,
    projectId,
    executionMode: 'smoke',
    effectiveConfig: {
      models: {
        explorer: { profileId, version: 1 },
        reproducer: { profileId, version: 1 },
        executor: { profileId, version: 1 },
        coordinator: { profileId, version: 1 },
      },
    },
  };
  const coordinator = {
    sessions: { read: async () => ({}) },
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
      reservations.push({ amount, requestId });
      return { id: randomUUID(), requestId, amount };
    },
    async settle(_scope, _proof, id, amount, source) {
      settlements.push({ id, amount, source });
    },
  };
  let httpCalls = 0;
  const transport = async (_url, init) => {
    const index = httpCalls;
    const status = statuses[Math.min(index, statuses.length - 1)];
    httpCalls += 1;
    if (status === 'hang')
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          'abort',
          () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          { once: true },
        );
      });
    if (status === 'reset')
      throw Object.assign(new TypeError('fetch failed'), {
        cause: new Error('ECONNRESET'),
      });
    if (status !== 200) return new Response('{"error":"x"}', { status });
    if (sseEmbeddedError && index === 0) {
      const partial = sseEmbeddedErrorAfterContent
        ? 'data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'
        : '';
      const status =
        sseEmbeddedStatus === undefined ? '' : `,"status":${sseEmbeddedStatus}`;
      return new Response(
        `${partial}event: error\ndata: {"error":{"message":"embedded provider failure"${status}}}\n\n`,
        {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        },
      );
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: outputs[index] ?? '{"done":true,"toolCalls":[]}',
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 6 },
      }),
      { status: 200 },
    );
  };
  const options = createWorkerModelOptions({
    transport,
    load: async () => ({ document: doc, apiKey: 'test-key-not-logged' }),
  });
  const model = new BoundModel(
    coordinator,
    { projectId, workerId: 'w-p10' },
    options,
  );
  const runtime = new RuntimeClient(
    coordinator,
    { projectId, workerId: 'w-p10' },
    {},
    options,
  );
  const payload = {
    purpose,
    // A text part holds at most 60000 characters (ModelPart contract).
    messages: [
      {
        role: 'user',
        content: Array.from(
          { length: Math.ceil(text.length / 40_000) },
          (_, i) => ({
            type: 'text',
            text: text.slice(i * 40_000, (i + 1) * 40_000),
          }),
        ),
      },
    ],
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['done', 'toolCalls'],
      properties: { done: { type: 'boolean' }, toolCalls: { type: 'array' } },
    },
    ...(maxOutputTokens === null ? {} : { maxOutputTokens }),
  };
  const proof = {
    taskId,
    leaseToken: 'tok',
    fencingToken: 1,
    contextVersion: 1,
  };
  const all = () => txs.flat();
  return {
    job,
    recognize: () => model.callAuthRecognition(proof, payload),
    complete: () =>
      model.complete(proof, {
        ...payload,
        taskId,
        profileId,
        contextVersion: 1,
      }),
    call: (signal) => model.call(proof, role, payload, undefined, signal),
    runtimeCall: (signal) =>
      runtime.model(proof, role, payload, undefined, signal),
    txs,
    reservations,
    settlements,
    all,
    httpCalls: () => httpCalls,
    queryCalls,
  };
}

test('agent requests persist their rendered version once on execute, explore and reproduce jobs', async () => {
  for (const [role, stage] of [
    ['executor', 'execute'],
    ['explorer', 'explore'],
    ['reproducer', 'reproduce'],
  ]) {
    const h = modelHarness({ jobRole: role, role, stage, statuses: [200] });
    const record = await h.runtimeCall();
    assert.equal(record.promptVersion, PROMPT_VERSION);
    assert.deepEqual(h.job.result, {
      stage,
      promptVersion: record.promptVersion,
    });
    await h.runtimeCall();
    assert.equal(
      h.all().filter((sql) => sql.startsWith('UPDATE jobs SET result=')).length,
      1,
    );
    assert.ok(
      h.txs.some(
        (tx) =>
          tx.some((sql) => sql.startsWith('UPDATE jobs SET result=')) &&
          tx.some((sql) => sql.startsWith('INSERT INTO model_requests')),
      ),
    );
  }
});

test('a resumed job retains earlier versions in first-use order and deduplicates retries', async () => {
  for (const prior of ['mo.48', ['mo.47', 'mo.48']]) {
    const h = modelHarness({ statuses: [503, 200] });
    h.job.result.promptVersion = prior;
    const record = await h.call();
    assert.equal(record.providerCalls, 2);
    await h.call();
    assert.deepEqual(
      h.job.result.promptVersion,
      [prior, PROMPT_VERSION].flat(),
    );
  }
});

test('auth recognition and generic completion do not attribute their versions to session work', async () => {
  const h = modelHarness({ statuses: [200] });
  assert.equal((await h.recognize()).promptVersion, 'auth.ai.1');
  assert.equal((await h.complete()).promptVersion, '1.0');
  assert.equal(h.httpCalls(), 2);
  assert.deepEqual(h.job.result, { stage: 'execute' });
  await h.call();
  await h.recognize();
  assert.equal(h.job.result.promptVersion, PROMPT_VERSION);
});

test('BoundModel absorbs recovered transient retries and counts one final circuit verdict plus per-attempt budgets', async () => {
  const recovered = modelHarness({ statuses: [503, 200] });
  const record = await recovered.call();
  assert.equal(record.requestResult, 'ok');
  assert.equal(record.errorCode, null);
  assert.equal(record.providerCalls, 2);
  assert.equal(record.requests, 2);
  assert.equal(record.usageSource, 'mixed');
  assert.equal(recovered.httpCalls(), 2);
  assert.equal(recovered.reservations.length, 2);
  assert.notEqual(
    recovered.reservations[0].requestId,
    recovered.reservations[1].requestId,
    'each provider send receives a distinct reservation id',
  );
  assert.equal(recovered.settlements.length, 2);
  assert.equal(
    record.outputTokens,
    null,
    'the failed HTTP error body is not counted as generated output',
  );
  assert.equal(
    recovered
      .all()
      .filter((sql) =>
        sql.startsWith(
          'INSERT INTO model_profile_circuit_breakers(profile_id)',
        ),
      ).length,
    0,
    'an absorbed 503 is not counted as an outage when the retry succeeds',
  );
  assert.ok(
    recovered.all().some((sql) => sql.startsWith('WITH previous AS')),
    'the successful response clears any prior outage streak',
  );
});

test('BoundModel retries a pre-response reset with a fresh reservation and one successful P10 result', async () => {
  const reset = modelHarness({ statuses: ['reset', 200] });
  const record = await reset.call();
  assert.equal(record.requestResult, 'ok');
  assert.equal(record.errorCode, null);
  assert.equal(record.providerCalls, 2);
  assert.equal(reset.httpCalls(), 2);
  assert.equal(reset.reservations.length, 2);
  assert.equal(reset.settlements.length, 2);
  assert.equal(record.requests, 2);
  assert.equal(record.usageSource, 'mixed');
  assert.equal(
    reset
      .all()
      .filter((sql) =>
        sql.startsWith(
          'INSERT INTO model_profile_circuit_breakers(profile_id)',
        ),
      ).length,
    0,
    'a recovered transport failure is not an outage streak increment',
  );
});

test('BoundModel retries an HTTP-200 SSE upstream 502 error only before generated content and retains source diagnostics', async () => {
  const previous = process.env.LOCALQA_OPENAI_STREAM;
  process.env.LOCALQA_OPENAI_STREAM = '1';
  try {
    const recovered = modelHarness({
      statuses: [200, 200],
      sseEmbeddedError: true,
      sseEmbeddedStatus: 502,
    });
    const record = await recovered.call();
    assert.ok(['ok', 'repaired'].includes(record.requestResult));
    assert.equal(record.errorCode, null);
    assert.equal(record.providerCalls, 2, 'one pre-content transient retry');
    assert.equal(recovered.httpCalls(), 2);
    assert.equal(recovered.reservations.length, 2);
    const firstResponse = recovered.queryCalls.find(({ sql, params }) => {
      if (
        !sql.startsWith('UPDATE model_requests SET status=$4') ||
        typeof params[1] !== 'string'
      )
        return false;
      const diagnostic = JSON.parse(params[1]);
      return diagnostic.providerFailureSource === 'upstream_error';
    });
    assert.ok(firstResponse);
    const diagnostic = JSON.parse(firstResponse.params[1]);
    assert.equal(diagnostic.httpStatus, 200, 'preserve the actual wire status');
    assert.equal(
      diagnostic.providerStatus,
      502,
      'retain embedded upstream status',
    );
    assert.equal(diagnostic.errorCode, 'SERVICE_UNAVAILABLE');

    const partial = modelHarness({
      statuses: [200],
      sseEmbeddedError: true,
      sseEmbeddedStatus: 502,
      sseEmbeddedErrorAfterContent: true,
    });
    const notReplayed = await partial.call();
    assert.equal(notReplayed.errorCode, 'SERVICE_UNAVAILABLE');
    assert.equal(
      partial.httpCalls(),
      1,
      'never replay a partially streamed answer',
    );
  } finally {
    if (previous === undefined) delete process.env.LOCALQA_OPENAI_STREAM;
    else process.env.LOCALQA_OPENAI_STREAM = previous;
  }
});

test('BoundModel does not replay an HTTP-200 SSE error after generated content has started', async () => {
  const previous = process.env.LOCALQA_OPENAI_STREAM;
  process.env.LOCALQA_OPENAI_STREAM = '1';
  try {
    const partial = modelHarness({
      statuses: [200],
      sseEmbeddedError: true,
      sseEmbeddedStatus: 502,
      sseEmbeddedErrorAfterContent: true,
    });
    const record = await partial.call();
    assert.equal(record.errorCode, 'SERVICE_UNAVAILABLE');
    assert.equal(partial.httpCalls(), 1);
  } finally {
    if (previous === undefined) delete process.env.LOCALQA_OPENAI_STREAM;
    else process.env.LOCALQA_OPENAI_STREAM = previous;
  }
});

test('BoundModel persists repair count and only first-round schema paths', async () => {
  const h = modelHarness({
    statuses: [200, 200],
    outputs: [
      '{"done":"LEAK_SENTINEL","toolCalls":[]}',
      '{"done":true,"toolCalls":[]}',
    ],
  });
  const record = await h.call();
  assert.ok(['ok', 'repaired'].includes(record.requestResult));
  assert.equal(record.errorCode, null);
  assert.equal(record.repairCount, 1);
  const diagnosticUpdate = h.queryCalls.find(
    ({ sql }) =>
      sql.startsWith('UPDATE model_requests') &&
      sql.includes('redacted_diagnostic=redacted_diagnostic || $5::jsonb'),
  );
  assert.ok(diagnosticUpdate, 'logical-call diagnostics are persisted');
  const diagnostic = diagnosticUpdate.params[4];
  assert.equal(diagnostic.repairCount, 1);
  assert.ok(diagnostic.schemaErrorTrace.length > 0);
  assert.ok(Array.isArray(diagnostic.outputShapeDiagnostics));
  assert.ok(
    diagnostic.outputShapeDiagnostics.every((item) =>
      ['empty', '1-64', '65-256', '257-1024', '1025-4096', '4097+'].includes(
        item.lengthBucket,
      ),
    ),
  );
  assert.doesNotMatch(
    JSON.stringify(diagnostic),
    /model-output-private-sentinel/u,
  );
  assert.ok(
    diagnostic.schemaErrorTrace.every(
      (path) => !path.includes('LEAK_SENTINEL'),
    ),
  );
  assert.ok(!JSON.stringify(diagnostic).includes('LEAK_SENTINEL'));
});

test('BoundModel: a 503 or a dropped connection is counted in its own transaction; 429 and timeouts are not', async () => {
  const outage = modelHarness({ statuses: [503] });
  const record = await outage.call();
  assert.equal(record.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(
    outage.httpCalls(),
    3,
    'gateway retries 5xx twice before the final failure',
  );
  const outageTx = outage.txs.find((statements) =>
    statements.some((sql) =>
      sql.startsWith('INSERT INTO model_profile_circuit_breakers(profile_id)'),
    ),
  );
  assert.ok(outageTx, 'outage recorded');
  assert.equal(
    outage
      .all()
      .filter((sql) =>
        sql.startsWith(
          'INSERT INTO model_profile_circuit_breakers(profile_id)',
        ),
      ).length,
    1,
    'the exhausted retry set is one model call and increments the circuit once',
  );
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
  assert.equal(refused.job.result.promptVersion, undefined);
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
    if (sql.includes('LEFT JOIN LATERAL')) {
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
    if (sql.includes('LEFT JOIN LATERAL')) {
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
    if (sql.includes('LEFT JOIN LATERAL')) return { rows: [], rowCount: 0 };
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

test('P16 review D1: three failed attempts of a 40k-input call settle about 3x the input estimate, not 3x input plus the output reservation', async () => {
  const h = modelHarness({
    statuses: [503, 503, 503],
    jobRole: 'coordinator',
    role: 'planner',
    purpose: 'plan',
    text: 'x'.repeat(160_000),
    contextWindowTokens: 400_000,
    profileMaxOutputTokens: 32_768,
    maxOutputTokens: null,
  });
  const record = await h.call();
  assert.equal(record.errorCode, 'SERVICE_UNAVAILABLE');
  assert.equal(h.httpCalls(), 3);
  assert.equal(h.reservations.length, 3);
  assert.equal(h.settlements.length, 3);
  let charged = 0;
  let reserved = 0;
  for (const [i, settled] of h.settlements.entries()) {
    const held = h.reservations[i].amount.totalTokens;
    assert.equal(settled.source, 'estimated');
    assert.equal(settled.amount.modelCalls, 1);
    // The input estimate only; the 16384-token plan output reserve is released.
    assert.equal(held - settled.amount.totalTokens, 16384);
    assert.ok(
      settled.amount.totalTokens >= 40_000 &&
        settled.amount.totalTokens < 45_000,
      String(settled.amount.totalTokens),
    );
    charged += settled.amount.totalTokens;
    reserved += held;
  }
  assert.equal(reserved - charged, 3 * 16384);
  assert.ok(charged < 3 * 45_000, String(charged));
  const updates = h.queryCalls.filter(({ sql }) =>
    sql.startsWith('UPDATE model_requests SET status=$4'),
  );
  assert.equal(updates.length, 3);
  for (const { params } of updates) {
    assert.equal(params[3], 'settled');
    const diagnostic = JSON.parse(params[1]);
    assert.equal(diagnostic.usageSource, 'estimated');
    assert.equal(diagnostic.outputTokens, null, 'output stays unknown');
    assert.equal(diagnostic.httpStatus, 503);
  }
});

test('P16 review: a caller cancellation is not retried or counted by the breaker, and the runtime raises CANCELLED', async () => {
  const waitForSend = async (h) => {
    for (let i = 0; i < 400 && h.httpCalls() < 1; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
  };
  const h = modelHarness({ statuses: ['hang', 200] });
  const controller = new AbortController();
  const pending = h.call(controller.signal);
  await waitForSend(h);
  controller.abort();
  const record = await pending;
  assert.equal(record.errorCode, 'USER_CANCELLED');
  assert.equal(h.httpCalls(), 1, 'a cancelled call is not retried');
  assert.equal(
    h
      .all()
      .filter((sql) =>
        sql.startsWith(
          'INSERT INTO model_profile_circuit_breakers(profile_id)',
        ),
      ).length,
    0,
    'a cancellation is no outage',
  );
  assert.equal(
    h.all().some((sql) => sql.startsWith('WITH previous AS')),
    false,
    'nor an answer',
  );
  const r = modelHarness({ statuses: ['hang', 200] });
  const cancel = new AbortController();
  const viaRuntime = r.runtimeCall(cancel.signal);
  await waitForSend(r);
  cancel.abort();
  await assert.rejects(
    viaRuntime,
    (error) =>
      error.code === 'CANCELLED' && error.constructor.name === 'DomainError',
  );
  assert.equal(r.httpCalls(), 1);
});
