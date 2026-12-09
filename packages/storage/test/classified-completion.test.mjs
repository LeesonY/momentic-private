// Exercise the real repository and report ledger reader on transactional SQL
// doubles. No PostgreSQL connection, workers, or network.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { LeaseRepository } from '../dist/leases.js';
import { hashPayload, hashToken } from '../dist/crypto.js';
import { readCaseWriteHolds } from '../dist/business-write.js';

const rows = (values = []) => ({
  rows: structuredClone(values),
  rowCount: values.length,
});
const ownerWhere = 'project_id=$1 AND run_id=$2 AND task_id=$3';
const fenceWhere = `${ownerWhere} AND fencing_token=$4`;
const pendingWhere = `${fenceWhere} AND outcome='pending' AND business_write_kind IS NOT NULL AND auth_session_id IS NULL`;
const owned = (row, [project, run, task]) =>
  row.project_id === project && row.run_id === run && row.task_id === task;
const fenced = (row, params) =>
  owned(row, params) && row.fencing_token === String(params[3]);
const classified = (row) =>
  row.business_write_kind !== null && row.auth_session_id === null;

function fixture({ service = true } = {}) {
  let now = Date.parse('2026-12-04T07:51:00Z');
  const [projectId, runId, taskId, caseId] = Array.from({ length: 4 }, () =>
    randomUUID(),
  );
  const scope = { projectId, workerId: 'completion-fixture' };
  const proof = {
    taskId,
    fencingToken: 7,
    leaseToken: 'test-lease',
    contextVersion: 2,
  };
  const owner = { project_id: projectId, run_id: runId, task_id: taskId };
  const binding = { ...owner, fencing_token: String(proof.fencingToken) };
  const actor = { userId: randomUUID() };
  const result = { ok: true, summary: 'Caller completion text' };
  const input = {
    status: 'succeeded',
    fencingToken: proof.fencingToken,
    result,
    resultHash: hashPayload(result),
  };
  const future = new Date(now + 30_000);
  const used = {
    activeSeconds: 5,
    actions: 10,
    modelCalls: 1,
    reproductions: 0,
    totalTokens: 100,
  };
  const limits = {
    maxCases: 8,
    maxPages: 6,
    maxDepth: 2,
    maxActiveSeconds: 60,
    maxActionsPerCase: 20,
    maxActions: 100,
    maxModelCalls: 100,
    maxReproductions: 3,
    concurrency: 2,
    maxTotalTokens: 300000,
  };
  let state = {
    job: {
      ...binding,
      id: taskId,
      worker_id: scope.workerId,
      lease_until: future,
      status: 'running',
      role: 'executor',
      started_at: new Date(now - 4000),
      result: null,
      result_hash: null,
      document: {
        id: taskId,
        runId,
        caseId,
        role: 'executor',
        status: 'running',
        summary: 'execute',
        attempt: 1,
        elapsedSeconds: 0,
      },
    },
    lease: {
      token_hash: hashToken(proof.leaseToken),
      lease_until: future,
      released_at: null,
    },
    run: { status: 'running', context_version: 2, termination_reason: null },
    budget: {
      used,
      limits,
      reserved: { actions: 0, modelCalls: 1, totalTokens: 200 },
    },
    samples: [{ sampleAt: now - 2000, active: true, carry: 0.5 }],
    intents: [],
    steps: [],
    reservations: [],
    events: [],
  };
  const transactions = [];
  let failTaskEvent = false;
  let runLockDelay = 0;

  function addIntent({
    kind = 'save',
    outcome = 'pending',
    auth = null,
    context = proof.contextVersion,
    bind = {},
    stepStatus = outcome === 'pending' ? 'running' : outcome,
    chargeStatus = outcome === 'pending' ? 'reserved' : 'settled',
  } = {}) {
    const scope = { ...binding, ...bind };
    const reservation = {
      ...scope,
      id: randomUUID(),
      kind: 'action',
      status: chargeStatus,
      reserved: { actions: 1 },
      charged: chargeStatus === 'reserved' ? null : { actions: 1 },
    };
    const toolName = kind === 'send' ? 'press' : 'click';
    const intent = {
      ...scope,
      id: randomUUID(),
      reservation_id: reservation.id,
      context_version: context,
      outcome,
      business_write_kind: kind,
      auth_session_id: auth,
      result_hash: outcome === 'pending' ? null : hashPayload({ outcome }),
      execution_state: outcome === 'pending' ? 'issued' : 'completed',
      tool_call: { name: toolName },
    };
    const id = randomUUID();
    const seq = state.steps.length + 1;
    const step = {
      id,
      project_id: scope.project_id,
      run_id: scope.run_id,
      task_id: scope.task_id,
      action_id: intent.id,
      seq,
      document: {
        id,
        seq,
        toolName,
        caseId,
        runId: scope.run_id,
        taskId: scope.task_id,
        status: stepStatus,
        summary: stepStatus === 'running' ? 'Intent persisted' : 'Settled',
        targetDescription: toolName,
        evidenceRefs: [],
        thought: 'redacted diagnostic',
        createdAt: new Date(now - 1000).toISOString(),
        finishedAt:
          stepStatus === 'running' ? null : new Date(now).toISOString(),
      },
    };
    if (
      chargeStatus === 'reserved' &&
      scope.project_id === projectId &&
      scope.run_id === runId
    )
      state.budget.reserved.actions++;
    state.intents.push(intent);
    state.steps.push(step);
    state.reservations.push(reservation);
    return { intent, step, reservation };
  }

  async function transaction(work) {
    const draft = structuredClone(state);
    const {
      job,
      lease,
      run,
      budget,
      intents,
      steps,
      reservations,
      samples,
      events,
    } = draft;
    const queries = [];
    transactions.push(queries);
    let locked = 0;
    const client = {
      async query(query, p = []) {
        const sql = query.replace(/\s+/g, ' ').trim();
        queries.push(sql);
        if (sql === 'SELECT is_admin() AS allowed')
          return rows([{ allowed: service }]);
        if (
          sql.startsWith('SELECT j.*,r.context_version,r.status run_status')
        ) {
          const current = sql.includes('AS lease_active');
          assert.match(sql, /j\.fencing_token=\$4 .*l\.token_hash=\$5/);
          const [task, project, worker, fence, token] = current
            ? [p[1], p[0], ...p.slice(2)]
            : p;
          if (
            task !== job.id ||
            project !== job.project_id ||
            worker !== job.worker_id ||
            String(fence) !== job.fencing_token ||
            token !== lease.token_hash
          )
            return rows();
          if (current) {
            assert.equal(locked, 1);
            assert.match(sql, /FOR UPDATE OF j,l$/);
            if (job.status !== 'running' || lease.released_at) return rows();
          } else assert.match(sql, /FOR UPDATE OF j$/);
          locked++;
          return rows([
            {
              ...job,
              lease_active: job.lease_until > now && lease.lease_until > now,
            },
          ]);
        }
        if (
          sql.startsWith(
            'SELECT context_version,status,termination_reason FROM runs',
          )
        ) {
          assert.equal(locked, 2);
          assert.match(sql, /WHERE project_id=\$1 AND id=\$2 FOR UPDATE$/);
          assert.deepEqual(p, [projectId, runId]);
          locked++;
          now += runLockDelay;
          return rows([run]);
        }
        assert.equal(locked, 3, 'job then lease then run before settlement');
        if (
          sql.startsWith(
            'SELECT j.lease_until>clock_timestamp() AND l.lease_until>clock_timestamp() AS active',
          )
        ) {
          assert.deepEqual(p, [projectId, runId, taskId, job.fencing_token]);
          return rows([
            {
              active:
                job.lease_until > now &&
                lease.lease_until > now &&
                !lease.released_at,
            },
          ]);
        }
        if (
          sql ===
            `SELECT 1 FROM action_intents WHERE ${pendingWhere} LIMIT 1` ||
          sql ===
            `UPDATE action_intents SET outcome='unknown', execution_state='completed' WHERE ${pendingWhere} RETURNING id,reservation_id`
        ) {
          const pending = intents.filter(
            (i) => fenced(i, p) && classified(i) && i.outcome === 'pending',
          );
          if (sql.startsWith('SELECT')) return rows(pending.slice(0, 1));
          for (const i of pending)
            Object.assign(i, {
              outcome: 'unknown',
              execution_state: 'completed',
            });
          return rows(
            pending.map(({ id, reservation_id }) => ({ id, reservation_id })),
          );
        }
        if (
          sql ===
          `UPDATE steps SET document=document||$5::jsonb WHERE ${ownerWhere} AND action_id=ANY($4::uuid[]) AND document->>'status'='running' RETURNING document`
        ) {
          assert.ok(service);
          const changed = steps.filter(
            (s) =>
              owned(s, p) &&
              p[3].includes(s.action_id) &&
              s.document.status === 'running',
          );
          for (const step of changed) Object.assign(step.document, p[4]);
          return rows(changed.map(({ document }) => ({ document })));
        }
        if (
          sql ===
          `UPDATE budget_reservations SET status='unknown',charged=reserved WHERE ${fenceWhere} AND kind='action' AND status='reserved' AND id=ANY($5::uuid[]) RETURNING reserved`
        ) {
          const billed = reservations.filter(
            (r) =>
              fenced(r, p) &&
              r.kind === 'action' &&
              r.status === 'reserved' &&
              p[4].includes(r.id),
          );
          for (const r of billed)
            Object.assign(r, { status: 'unknown', charged: r.reserved });
          return rows(billed.map(({ reserved }) => ({ reserved })));
        }
        if (
          sql ===
          'SELECT used,reserved,limits FROM run_budgets WHERE project_id=$1 AND run_id=$2 FOR UPDATE'
        ) {
          assert.deepEqual(p, [projectId, runId]);
          return rows([budget]);
        }
        if (
          sql ===
          'UPDATE run_budgets SET used=$3,reserved=$4 WHERE project_id=$1 AND run_id=$2'
        ) {
          assert.deepEqual(p.slice(0, 2), [projectId, runId]);
          Object.assign(budget, { used: p[2], reserved: p[3] });
          return rows();
        }
        if (sql.includes('SELECT rb.active_sample')) {
          assert.ok(service);
          return rows([
            {
              active_sample: samples.at(-1) ?? null,
              milliseconds: now,
              active: job.status === 'running',
            },
          ]);
        }
        if (sql.startsWith('SELECT redacted_summary FROM audit_log')) {
          assert.ok(service);
          return rows(
            samples.length ? [{ redacted_summary: samples.at(-1) }] : [],
          );
        }
        if (
          sql.startsWith(
            "UPDATE run_budgets SET used=jsonb_set(used,'{activeSeconds}'",
          )
        ) {
          budget.used.activeSeconds += p[2];
          samples.push(p[3]);
          return rows();
        }
        if (
          sql ===
          'UPDATE run_budgets SET active_sample=$3 WHERE project_id=$1 AND run_id=$2'
        ) {
          samples.push(p[2]);
          return rows();
        }
        if (
          sql.startsWith('UPDATE jobs SET status=$2,result_hash=$3,result=$4')
        ) {
          assert.equal(p[0], taskId);
          Object.assign(job, {
            status: p[1],
            result_hash: p[2],
            result: p[3],
            finished_at: new Date(now),
          });
          return rows([job]);
        }
        if (sql.startsWith('UPDATE task_leases SET released_at=')) {
          assert.match(sql, /WHERE task_id=\$1 AND fencing_token=\$2$/);
          assert.deepEqual(p, [taskId, proof.fencingToken]);
          lease.released_at = new Date(now);
          return rows();
        }
        if (sql.startsWith('SELECT event_seq FROM runs'))
          return rows([{ event_seq: String(events.length) }]);
        if (sql.startsWith('INSERT INTO run_events')) {
          assert.deepEqual(p.slice(0, 3), [
            projectId,
            runId,
            events.length + 1,
          ]);
          if (failTaskEvent && p[3] === 'task.updated')
            throw new Error('simulated terminal event failure');
          events.push({ type: p[3], payload: structuredClone(p[4]) });
          return rows();
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    };
    const output = await work(client);
    state = draft; // Publish only on commit; a late failure discards every write.
    return output;
  }
  const repo = new LeaseRepository(
    service
      ? {
          actor: (a, work) => {
            assert.deepEqual(a, actor);
            return transaction(work);
          },
        }
      : {
          worker: (s, work) => {
            assert.deepEqual(s, scope);
            return transaction(work);
          },
        },
    service ? actor : undefined,
  );
  async function readHold() {
    // Only the owning case is present. The real read maps one row per outcome
    // without excluding terminal jobs; the double applies its ledger filters.
    const run = {
      id: runId,
      projectId,
      effectiveConfig: {
        actionPolicy: 'approved_workflows',
        taskIntent: 'flow',
      },
    };
    const holds = await readCaseWriteHolds(
      {
        async query(sql, p) {
          assert.match(
            sql,
            /a\.auth_session_id IS NULL AND a\.business_write_kind IS NOT NULL/,
          );
          assert.match(sql, /a\.outcome IN \('unknown','pending'\)/);
          assert.deepEqual(p.slice(0, 3), [projectId, runId, [caseId]]);
          return rows(
            ['unknown', 'pending'].flatMap((outcome) => {
              const i = state.intents.find(
                (i) =>
                  owned(i, [projectId, runId, taskId]) &&
                  classified(i) &&
                  i.outcome === outcome,
              );
              if (!i) return [];
              const s = state.steps.find((s) => s.action_id === i.id);
              return [
                {
                  outcome,
                  subject_id: caseId,
                  task_id: taskId,
                  step_id: s.id,
                  seq: s.seq,
                  tool_name: i.tool_call.name,
                  kind: i.business_write_kind,
                },
              ];
            }),
          );
        },
      },
      run,
      [caseId],
    );
    return holds.get(caseId);
  }
  const stored = ({ intent, step, reservation }) => ({
    intent: state.intents.find((i) => i.id === intent.id),
    step: state.steps.find((s) => s.id === step.id),
    reservation: state.reservations.find((r) => r.id === reservation.id),
  });
  return {
    complete: (changes = {}) =>
      repo.complete(scope, proof, { ...input, ...changes }),
    get state() {
      return state;
    },
    failTaskEvent: (fail) => {
      failTaskEvent = fail;
    },
    delayRunLock(ms) {
      runLockDelay = ms;
    },
    repo,
    input,
    scope,
    proof,
    transactions,
    addIntent,
    readHold,
    stored,
  };
}

const assertNoWrites = (txs) =>
  assert.ok(txs.flat().every((q) => !/^(UPDATE|INSERT)/.test(q)));

function assertSettled(f, original, reservationStatus = 'unknown') {
  const { intent, step, reservation } = f.stored(original);
  assert.deepEqual(intent, {
    ...original.intent,
    outcome: 'unknown',
    execution_state: 'completed',
  });
  assert.ok(Number.isFinite(Date.parse(step.document.finishedAt)));
  assert.deepEqual(step, {
    ...original.step,
    document: {
      ...original.step.document,
      status: 'unknown',
      reasonCode: 'ACTION_OUTCOME_UNKNOWN',
      summary: '写操作结果未知，需人工核对。',
      finishedAt: step.document.finishedAt,
    },
  });
  assert.deepEqual(reservation, {
    ...original.reservation,
    status: reservationStatus,
    charged: original.reservation.reserved,
  });
  assert.deepEqual(
    f.state.events.filter(
      (e) => e.type === 'step.recorded' && e.payload.id === step.id,
    ),
    [{ type: 'step.recorded', payload: step.document }],
  );
}

test('complete cannot settle or charge a classified intent if the lease expired while waiting for the run lock', async () => {
  const f = fixture();
  const pending = f.addIntent();
  const before = structuredClone(f.state);
  f.delayRunLock(30_001);
  await assert.rejects(() => f.complete(), { code: 'LEASE_EXPIRED' });
  assertNoWrites(f.transactions);
  assert.deepEqual(f.state, before);
  assert.equal(f.stored(pending).intent.outcome, 'pending');
  assert.equal(f.state.lease.released_at, null);
});

test('complete atomically settles only the live fence’s classified pending intents, Steps and budget', async () => {
  const f = fixture();
  const save = f.addIntent();
  const send = f.addIntent({ kind: 'send', context: 1 });
  const alreadyCharged = f.addIntent({
    kind: 'delete',
    chargeStatus: 'settled',
  });
  const unaffected = [
    f.addIntent({ kind: null }),
    f.addIntent({ kind: null, auth: randomUUID() }),
    ...['succeeded', 'failed', 'cancelled'].map((outcome) =>
      f.addIntent({ outcome }),
    ),
    f.addIntent({
      outcome: 'unknown',
      chargeStatus: 'unknown',
      stepStatus: 'running',
    }),
    ...[
      { fencing_token: '6' },
      { task_id: randomUUID() },
      { run_id: randomUUID() },
      { project_id: randomUUID() },
    ].map((bind) => f.addIntent({ bind })),
  ];
  const before = f.state;
  const completed = await f.complete();
  assert.equal(completed.status, 'succeeded');
  assert.equal(f.state.job.status, 'succeeded');
  assert.deepEqual(f.state.job.result, f.input.result);
  assert.equal(f.state.job.result_hash, f.input.resultHash);
  assert.ok(f.state.lease.released_at);
  assertSettled(f, save);
  assertSettled(f, send);
  assertSettled(f, alreadyCharged, 'settled');
  for (const original of unaffected)
    assert.deepEqual(f.stored(original), original);
  assert.deepEqual(f.state.budget.used, {
    ...before.budget.used,
    actions: 12,
    activeSeconds: 7,
  });
  assert.deepEqual(f.state.budget.reserved, {
    ...before.budget.reserved,
    actions: before.budget.reserved.actions - 2,
  });
  assert.deepEqual(
    f.state.samples.slice(-2).map((s) => s.active),
    [true, false],
  );
  assert.deepEqual(
    f.state.events.map((e) => e.type),
    [
      'budget.updated',
      'step.recorded',
      'step.recorded',
      'step.recorded',
      'task.updated',
    ],
  );
  assert.deepEqual(f.state.events[0].payload, {
    used: f.state.budget.used,
    limits: f.state.budget.limits,
  });
  assert.deepEqual(f.state.events.at(-1).payload, completed);
  assert.equal(f.transactions.length, 1);
  const [sql] = f.transactions;
  const terminal = sql.findIndex((q) =>
    q.startsWith('UPDATE jobs SET status='),
  );
  for (const table of [
    'action_intents',
    'steps',
    'budget_reservations',
    'run_budgets',
  ]) {
    const mutation = sql.findIndex((q) => q.startsWith(`UPDATE ${table} `));
    assert.ok(
      mutation >= 0 && mutation < terminal,
      `${table} before making task terminal`,
    );
  }
  assert.ok(
    sql.findIndex((q) => q.startsWith('UPDATE task_leases SET released_at=')) >
      terminal,
  );

  const after = f.state;
  assert.deepEqual(await f.complete(), completed);
  for (const changed of [
    { status: 'failed' },
    { resultHash: 'a'.repeat(64) },
    { result: { ok: false } },
  ])
    await assert.rejects(f.complete(changed), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.deepEqual(f.state, after);
  assertNoWrites(f.transactions.slice(1));
});

for (const status of ['succeeded', 'failed', 'cancelled', 'interrupted'])
  test(`${status} completion is unknown, not pending, to the case ledger used by reports`, async () => {
    const f = fixture();
    const save = f.addIntent();
    f.addIntent({ kind: null });
    assert.equal((await f.readHold()).pending.stepId, save.step.id);
    assert.equal((await f.complete({ status })).status, status);
    const hold = await f.readHold();
    assert.equal(hold.pending, undefined);
    assert.equal(hold.unknown.stepId, save.step.id);
    assert.equal(hold.unknown.kind, 'save');
    assertSettled(f, save);
  });

for (const service of [true, false])
  test(`legacy ordinary/auth completion is unchanged (service=${service})`, async () => {
    const f = fixture({ service });
    const unchanged = [
      f.addIntent({ kind: null }),
      f.addIntent({ kind: null, auth: randomUUID() }),
      f.addIntent({ outcome: 'succeeded' }),
    ];
    const before = f.state;
    const completed = await f.complete();
    for (const original of unchanged)
      assert.deepEqual(f.stored(original), original);
    assert.deepEqual(f.state.budget, before.budget);
    assert.deepEqual(f.state.samples, before.samples);
    assert.deepEqual(f.state.events, [
      { type: 'task.updated', payload: completed },
    ]);
  });

test('low-level worker role cannot bypass classified settlement', async () => {
  const f = fixture({ service: false });
  f.addIntent();
  const before = structuredClone(f.state);
  await assert.rejects(f.complete(), { code: 'VALIDATION_ERROR' });
  assert.deepEqual(f.state, before);
  assertNoWrites(f.transactions);
});

test('wrong fence, scope, context or hash never mutates or charges', async () => {
  const f = fixture();
  f.addIntent();
  const before = structuredClone(f.state);
  for (const [code, proof, input, scope] of [
    ['LEASE_EXPIRED', {}, { fencingToken: 6 }],
    ['LEASE_EXPIRED', { fencingToken: 6 }, { fencingToken: 6 }],
    ['LEASE_EXPIRED', { leaseToken: 'wrong-token' }],
    ['LEASE_EXPIRED', { taskId: randomUUID() }],
    ['LEASE_EXPIRED', {}, {}, { workerId: 'other-worker' }],
    ['LEASE_EXPIRED', {}, {}, { projectId: randomUUID() }],
    ['SCOPE_CHANGED', { contextVersion: 1 }],
    ['VALIDATION_ERROR', {}, { resultHash: 'a'.repeat(64) }],
  ]) {
    await assert.rejects(
      async () =>
        f.repo.complete(
          { ...f.scope, ...scope },
          { ...f.proof, ...proof },
          { ...f.input, ...input },
        ),
      { code },
    );
    assert.deepEqual(f.state, before);
  }
  assertNoWrites(f.transactions);
});

for (const [table, field, value, code] of [
  ['job', 'lease_until', new Date(0), 'LEASE_EXPIRED'],
  ['lease', 'lease_until', new Date(0), 'LEASE_EXPIRED'],
  ['lease', 'released_at', new Date(0), 'LEASE_EXPIRED'],
  ['run', 'status', 'cancelled', 'SCOPE_CHANGED'],
  ['run', 'termination_reason', 'model_failure', 'SCOPE_CHANGED'],
])
  test(`invalid ${table}.${field} refuses settlement (${code})`, async () => {
    const f = fixture();
    f.addIntent();
    f.state[table][field] = value;
    const before = structuredClone(f.state);
    await assert.rejects(f.complete(), { code });
    assert.deepEqual(f.state, before);
    assertNoWrites(f.transactions);
  });

test('terminal event failure rolls back all writes; subsequent completion charges once', async () => {
  const f = fixture();
  const save = f.addIntent();
  const before = structuredClone(f.state);
  f.failTaskEvent(true);
  await assert.rejects(f.complete(), /simulated terminal event failure/);
  assert.ok(
    f.transactions[0].some((sql) =>
      sql.startsWith('UPDATE task_leases SET released_at='),
    ),
  );
  assert.deepEqual(f.state, before);
  assert.equal((await f.readHold()).pending.stepId, save.step.id);
  f.failTaskEvent(false);
  await f.complete();
  assertSettled(f, save);
  assert.equal(f.state.budget.used.actions, before.budget.used.actions + 1);
  assert.equal(f.state.budget.reserved.actions, 0);
  assert.equal((await f.readHold()).unknown.stepId, save.step.id);
});
