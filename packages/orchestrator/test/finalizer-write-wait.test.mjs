import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { sanitizeText } from '@localqa/browser';
import { redactText } from '@localqa/model-gateway';
import { hashPayload, hashToken } from '@localqa/storage';
import { Coordinator } from '../dist/core.js';
import { WRITE_HOLD_WAIT_MS } from '../dist/write-safety.js';
import { sessionFixture } from './fixtures/session.mjs';

// Exercise the real finish/claim/tick, budget sampler and session conclusion.
// The double models already-committed rows and the clock at lock acquisition,
// not PostgreSQL locking, RLS or query timing.
function fixture() {
  const f = sessionFixture({ phase: 'finalize' });
  const { run, state, client } = f;
  const sourceRunId = randomUUID();
  const source = f.addFinding(f.addCase('not_run', { runId: sourceRunId }), {
    runId: sourceRunId,
    triageDisposition: 'closed',
  });
  const passed = f.addCase('passed', { retestOf: source.id });
  f.manager.status = 'succeeded';
  state.session.status = 'finalizing';
  state.session.retests = [
    {
      findingId: source.id,
      title: source.title,
      caseId: passed.definition.id,
      outcome: 'pending',
      recurrenceFindingId: null,
    },
  ];
  const job = f.addJob(null, {
    role: 'finalizer',
    stage: 'finalize',
    status: 'running',
  });
  const scope = { projectId: run.projectId, workerId: job.worker_id };
  const proof = {
    taskId: job.id,
    leaseToken: 'finalizer-lease',
    fencingToken: Number(job.fencing_token),
    contextVersion: run.contextVersion,
  };
  let now = Date.parse('2026-05-01T00:00:00.000Z');
  const sample = { sampleAt: now - 2000, active: true, carry: 0 };
  job.started_at = new Date(sample.sampleAt);
  job.lease_until = new Date(now + 5000);
  const lease = { until: now + 5000, released: false };
  let reserved = true;
  let hold = 'pending';
  let onRunLock;
  let onSessionRead;
  const reads = [];
  const observed = {};
  const rows = (value = []) => ({ rows: value, rowCount: value.length });
  const query = client.query.bind(client);
  const active = () =>
    job.status === 'running' &&
    !lease.released &&
    job.lease_until > now &&
    lease.until > now;
  client.query = async (sql, params = []) => {
    if (sql.startsWith('SELECT j.* FROM jobs j JOIN task_leases l')) {
      // Original proof can idempotently find its accepted result. A live
      // proof still needs both expiries and the unreleased current fence.
      if (sql.includes('l.token_hash=$3')) {
        assert.match(sql, /FOR UPDATE OF j$/);
        return rows(
          params[0] === job.id && params[2] === hashToken(proof.leaseToken)
            ? [{ ...job }]
            : [],
        );
      }
      assert.match(
        sql,
        /j\.lease_until>clock_timestamp\(\).*l\.lease_until>clock_timestamp\(\).*FOR UPDATE OF j,l/,
      );
      reads.push('job/lease');
      return rows(
        active() && params[4] === hashToken(proof.leaseToken)
          ? [{ ...job }]
          : [],
      );
    }
    if (sql.endsWith('FOR UPDATE') && sql.startsWith('SELECT id FROM runs')) {
      reads.push('run lock');
      onRunLock?.();
      return rows([{ id: run.id }]);
    }
    if (sql.includes('l.lease_until>clock_timestamp() AS active')) {
      assert.match(sql, /j\.lease_until>clock_timestamp\(\)/);
      assert.deepEqual(params, [run.projectId, job.id, proof.fencingToken]);
      reads.push('recheck');
      return rows([{ active: active(), now: new Date(now) }]);
    }
    if (sql === 'SELECT clock_timestamp() AS now')
      return rows([{ now: new Date(now) }]);
    if (sql.startsWith('SELECT document FROM run_sessions') && onSessionRead) {
      const hook = onSessionRead;
      onSessionRead = undefined;
      hook();
    }
    if (
      sql.includes('action_intents a') &&
      sql.includes('a.business_write_kind')
    ) {
      const decision = sql.includes(
        "lower(c.document->>'retestOf')=m.member_id::text",
      );
      const ids = typeof params[1] === 'string' ? params[2] : params[1];
      const subject =
        typeof params[1] === 'string' ? passed.definition.id : source.id;
      return rows(
        hold && decision && (!ids || ids.includes(subject))
          ? [
              {
                subject_id: subject,
                outcome: hold,
                task_id: source.id,
                step_id: null,
                seq: null,
                tool_name: 'click',
                kind: 'save',
              },
            ]
          : [],
      );
    }
    if (sql.startsWith('SELECT 1 FROM action_intents WHERE')) return rows();
    if (sql.startsWith("UPDATE jobs SET status='waiting',lease_until=NULL")) {
      const [, result, hash] = params;
      Object.assign(job, {
        status: 'waiting',
        lease_until: null,
        result,
        result_hash: hash,
      });
      return rows();
    }
    if (sql.startsWith("UPDATE jobs SET status='succeeded'")) {
      const [, result, hash] = params;
      Object.assign(job, {
        status: 'succeeded',
        result,
        result_hash: hash,
        finished_at: new Date(now),
      });
      return rows([
        { started_at: job.started_at, finished_at: job.finished_at },
      ]);
    }
    if (sql.startsWith('UPDATE task_leases SET released_at=')) {
      assert.deepEqual(params, [job.id, proof.fencingToken]);
      assert.equal(lease.released, false);
      lease.released = true;
      return rows();
    }
    if (sql.startsWith("UPDATE budget_reservations SET status='released'")) {
      assert.deepEqual(params, [run.projectId, job.id]);
      reserved = false;
      return rows();
    }
    if (sql.includes('SELECT rb.active_sample'))
      return rows([
        {
          active_sample: { ...sample },
          milliseconds: now,
          active: [...state.jobs.values()].some((j) => j.status === 'running'),
        },
      ]);
    if (sql.includes("action='active.sample'"))
      return rows([{ redacted_summary: { ...sample } }]);
    if (
      sql.startsWith(
        "UPDATE run_budgets SET used=jsonb_set(used,'{activeSeconds}'",
      )
    ) {
      run.budgetUsed.activeSeconds += params[2];
      Object.assign(sample, params[3]);
      return rows();
    }
    if (sql.startsWith('UPDATE run_budgets SET active_sample=$3')) {
      Object.assign(sample, params[2]);
      return rows();
    }
    if (sql.startsWith('SELECT 1 FROM jobs') && sql.includes('id <> ALL')) {
      return rows(
        [...state.jobs.keys()].filter((id) => !params[2].includes(id)),
      );
    }
    if (
      sql.startsWith('SELECT 1 FROM jobs') &&
      sql.includes("status='running'")
    ) {
      return rows(
        [...state.jobs.values()].filter((j) => j.status === 'running'),
      );
    }
    if (sql.includes('pg_try_advisory_xact_lock'))
      return rows([{ locked: true }]);
    if (sql.startsWith('SELECT count(*) FILTER(WHERE j.role')) {
      assert.match(sql, /b\.status='reserved' AND j\.status='running'/);
      return rows([
        {
          children: 0,
          project: 0,
          control: Number(reserved && job.status === 'running'),
        },
      ]);
    }
    if (sql.includes('FOR UPDATE OF j SKIP LOCKED LIMIT 1')) {
      observed.otherProjectAdmission = params;
      return rows(); // no claimable jobs in this test double
    }
    if (sql.startsWith('SELECT r.id FROM runs r WHERE r.project_id=$1')) {
      return rows(run.status === 'running' ? [{ id: run.id }] : []);
    }
    if (sql.startsWith("SELECT c.id,v.document->>'status' status"))
      return rows([{ status: 'passed' }]);
    if (
      /^(UPDATE model_requests m|UPDATE auth_profile_run_locks|UPDATE budget_reservations b|UPDATE steps s SET)/.test(
        sql,
      ) ||
      (sql.includes('FROM input_requests i') && sql.includes('FOR UPDATE'))
    )
      return rows();
    return query(sql, params);
  };
  const coordinator = () => {
    const c = new Coordinator({
      db: {},
      vault: {},
      serviceActor: { userId: run.creatorId },
    });
    c.tx = async (work) => {
      // Roll back the fixture rows mutated by the direct/deferred finish.
      const before = {
        job: { ...job },
        session: state.session,
        seq: state.seq,
        events: state.events.length,
        released: lease.released,
        reserved,
        sample: { ...sample },
        activeSeconds: run.budgetUsed.activeSeconds,
      };
      try {
        return await work(client);
      } catch (error) {
        Object.assign(job, before.job);
        state.session = before.session;
        state.seq = before.seq;
        state.events.length = before.events;
        lease.released = before.released;
        reserved = before.reserved;
        Object.assign(sample, before.sample);
        run.budgetUsed.activeSeconds = before.activeSeconds;
        throw error;
      }
    };
    c.change = f.coordinator.change;
    c.leases.recoverExpired = async () => {};
    c.authImportService.endTask = async () => null;
    c.authExecution.endTaskSignIn = async () => {};
    return c;
  };
  const worker = coordinator();
  const submitted = {
    stage: 'finalize',
    conclusion: {
      overview: '测试结束 token=discard-this',
      caseComments: [],
      coverageGaps: [],
    },
  };
  return {
    ...f,
    worker,
    coordinator,
    scope,
    proof,
    job,
    lease,
    sample,
    passed,
    observed,
    reads,
    submitted,
    reserved: () => reserved,
    advance: (ms) => {
      now += ms;
    },
    settle: (next = null) => {
      hold = next;
    },
    beforeRunLock: (fn) => {
      onRunLock = fn;
    },
    beforeSessionRead: (fn) => {
      onSessionRead = fn;
    },
    finish: (payload = submitted) => worker.finish(scope, proof, payload),
  };
}

test('redaction-empty overview is replaced and unknown case comments do not poison finalization', async () => {
  const f = fixture();
  const unknownCaseId = randomUUID();
  await f.finish({
    stage: 'finalize',
    conclusion: {
      overview: ' ',
      caseComments: [{ caseId: unknownCaseId, comment: 'unknown case' }],
      coverageGaps: [],
    },
  });
  const conclusion = f.job.result.finalizerWriteWait.conclusion;
  assert.ok(conclusion.overview.trim().length > 0);
  assert.deepEqual(conclusion.caseComments, []);
});

test('late pending finalizer durably yields the only control slot and idle time, then publishes without a Worker lease', async () => {
  const f = fixture();
  const otherProject = { projectId: randomUUID(), workerId: 'another-worker' };
  await f.worker.claim(otherProject);
  assert.deepEqual(f.observed.otherProjectAdmission, [
    otherProject.projectId,
    false,
    true,
  ]);
  await f.finish();
  assert.equal(f.job.status, 'waiting');
  assert.equal(f.job.lease_until, null);
  assert.equal(f.lease.released, true);
  assert.equal(f.reserved(), false);
  assert.equal(f.sample.active, false);
  assert.equal(f.run.budgetUsed.activeSeconds, 2);
  assert.equal(f.state.session.status, 'finalizing');
  assert.equal(f.state.session.retests[0].outcome, 'pending');
  assert.doesNotMatch(JSON.stringify(f.job.result), /discard-this/);
  const wait = structuredClone(f.job.result.finalizerWriteWait);
  const resultHash = f.job.result_hash;
  const events = f.state.events.length;
  await f.finish();
  await assert.rejects(f.finish({ ...f.submitted, extra: true }), {
    code: 'IDEMPOTENCY_CONFLICT',
  });
  assert.equal(f.state.events.length, events);

  // A separate coordinator only needs the committed job and run rows.
  const ticker = f.coordinator();
  await ticker.claim(otherProject);
  assert.deepEqual(f.observed.otherProjectAdmission, [
    otherProject.projectId,
    true,
    true,
  ]);
  f.advance(6000); // Past the original lease but inside the write deadline.
  await ticker.tick(f.run.projectId);
  assert.equal(f.job.status, 'waiting');
  assert.deepEqual(f.job.result.finalizerWriteWait, wait);
  f.settle();
  await ticker.tick(f.run.projectId);
  assert.equal(f.job.status, 'succeeded');
  assert.equal(f.job.result_hash, resultHash);
  assert.equal(f.job.result.finalizerWriteWait, undefined);
  assert.equal(f.state.session.retests[0].outcome, 'fixed');
  assert.equal(f.run.status, 'completed');
  assert.equal(f.run.budgetUsed.activeSeconds, 2);
  assert.equal(f.state.enqueued.length, 0);
  const taskEvents = () =>
    f.state.events
      .filter((e) => e.type === 'task.updated')
      .map((e) => e.payload.status);
  assert.deepEqual(taskEvents(), ['waiting', 'succeeded']);
  await f.finish();
  await ticker.tick(f.run.projectId);
  assert.deepEqual(taskEvents(), ['waiting', 'succeeded']);
});

for (const outcome of ['pending', 'unknown']) {
  test(`a deferred first retest still ${outcome} closes inconclusive without changing its case pass`, async () => {
    const f = fixture();
    await f.finish();
    assert.equal(f.job.status, 'waiting');
    f.settle(outcome);
    f.advance(outcome === 'pending' ? WRITE_HOLD_WAIT_MS : 1000);
    await f.coordinator().tick(f.run.projectId);
    assert.equal(f.run.status, 'completed');
    assert.equal(f.job.status, 'succeeded');
    assert.equal(f.state.session.retests[0].outcome, 'inconclusive');
    assert.equal(f.state.session.retests[0].verdictId, f.passed.verdict.id);
    assert.equal(f.currentCase(f.passed.definition).outcome, 'passed');
    assert.equal(f.run.budgetUsed.activeSeconds, 2);
  });
}

test('a valid Unicode gap remains intact when the finalizer persists its conclusion', async () => {
  const f = fixture();
  const gap = `${'a'.repeat(999)}🚀`;
  await f.finish({
    ...f.submitted,
    conclusion: { ...f.submitted.conclusion, coverageGaps: [gap] },
  });
  assert.equal(f.job.status, 'waiting');
  assert.equal(f.job.result.finalizerWriteWait.conclusion.coverageGaps[0], gap);
  assert.doesNotMatch(JSON.stringify(f.job.result), /\\ud83d/i);
  f.settle();
  await f.coordinator().tick(f.run.projectId);
  assert.equal(f.job.status, 'succeeded');
  assert.ok(f.state.session.coverageGaps.includes(gap));
});

for (const deferred of [false, true]) {
  test(`the ${deferred ? 'resumed' : 'direct'} finalizer caps its published summary after redaction`, async () => {
    const f = fixture();
    const overview = `${'🚀'.repeat(3992)} token=x`;
    if (!deferred) f.settle();
    await f.finish({
      ...f.submitted,
      conclusion: { ...f.submitted.conclusion, overview },
    });
    assert.equal(f.job.status, deferred ? 'waiting' : 'succeeded');
    if (deferred) {
      assert.doesNotMatch(
        f.job.result.finalizerWriteWait.conclusion.overview,
        /token=x/,
      );
      f.settle();
    }
    await f.coordinator().tick(f.run.projectId);
    assert.equal(f.job.status, 'succeeded');
    assert.equal(f.run.status, 'completed');
    assert.equal(Array.from(f.state.session.summary).length, 4000);
    assert.doesNotMatch(f.state.session.summary, /token=x/);
    assert.doesNotMatch(JSON.stringify(f.state.session), /\\ud83d/i);
  });
}

function quotedSubmission(f, nearLimits = true) {
  const detail =
    '口令：“fixture words”，已核对订单；访问凭证：「fixture alias」，仍需复查。';
  const text = (label, max) => {
    if (!nearLimits) return label + detail;
    // Bearer x expands by nine code points. Clipping with the quoted values
    // still present cuts off the prose after the last closing quote.
    const prefix = `${label} Bearer x `;
    const padding = max - Array.from(prefix + detail).length - 3;
    return prefix + '🚀'.repeat(padding) + detail;
  };
  return {
    ...f.submitted,
    conclusion: {
      overview: text('总览：', 4000),
      caseComments: [
        { caseId: f.passed.definition.id, comment: text('备注：', 1000) },
      ],
      coverageGaps: [text('覆盖缺口：', 1000)],
    },
  };
}

function assertRedactedQuotedText(text, max, sink) {
  assert.equal(
    text.match(/fixture|words|alias/)?.[0],
    undefined,
    `${sink} leaks part of a quoted credential`,
  );
  assert.ok(text.includes('已核对订单'), `${sink} lost prose after ”`);
  assert.ok(text.endsWith('仍需复查。'), `${sink} lost prose after 」`);
  assert.ok(Array.from(text).length <= max, `${sink} exceeds its length limit`);
}

function assertRedactedJobConclusion(conclusion, sink) {
  assertRedactedQuotedText(conclusion.overview, 4000, `${sink} overview`);
  assertRedactedQuotedText(
    conclusion.caseComments[0].comment,
    1000,
    `${sink} case comment`,
  );
  assertRedactedQuotedText(conclusion.coverageGaps[0], 1000, `${sink} gap`);
}

function assertRedactedSessionPublication(f) {
  const events = f.state.events.filter((e) => e.type === 'session.updated');
  assert.ok(events.length > 0, 'expected a published conclusion');
  for (const [report, sink] of [
    ...events.map(({ payload }) => [payload, 'session.updated']),
    [f.state.session, 'stored session'],
  ]) {
    assert.equal(report.status, 'complete');
    assertRedactedQuotedText(report.summary, 4000, `${sink} summary`);
    const gap = report.coverageGaps.find((value) =>
      value.startsWith('覆盖缺口：'),
    );
    assert.ok(gap, `${sink} discarded the submitted coverage gap`);
    assertRedactedQuotedText(gap, 1000, `${sink} gap`);
  }
}

for (const deferred of [false, true]) {
  test(`a ${deferred ? 'waiting' : 'budget-stopped'} finalizer strips complete quoted credentials before clipping`, async () => {
    const f = fixture();
    const result = quotedSubmission(f);
    const hash = hashPayload({ result, results: null, reason: null });
    if (!deferred) {
      f.run.terminationReason = 'budget_limit';
      f.settle();
    }
    await f.finish(result);
    assert.equal(f.job.result_hash, hash);
    assert.equal(f.lease.released, true);
    assert.equal(f.reserved(), false);
    if (deferred) {
      assert.equal(f.job.status, 'waiting');
      assert.equal(f.job.lease_until, null);
      assert.equal(f.state.session.status, 'finalizing');
      assert.equal(f.state.session.retests[0].outcome, 'pending');
      assertRedactedJobConclusion(
        f.job.result.finalizerWriteWait.conclusion,
        'waiting job',
      );
      f.settle();
    } else {
      assert.equal(f.job.status, 'succeeded');
      assertRedactedJobConclusion(
        f.job.result.conclusion,
        'budget-stopped job',
      );
    }
    f.advance(6000); // The ticker cannot depend on a live Worker lease.
    await f.coordinator().tick(f.run.projectId);
    assert.equal(f.job.status, 'succeeded');
    assert.equal(f.job.result_hash, hash);
    assert.equal(f.job.result.finalizerWriteWait, undefined);
    assert.equal(f.run.status, 'completed');
    assert.equal(f.state.session.retests[0].outcome, 'fixed');
    assert.deepEqual(
      f.state.events
        .filter((e) => e.type === 'task.updated')
        .map((e) => e.payload.status),
      deferred ? ['waiting', 'succeeded'] : ['succeeded'],
    );
    assertRedactedJobConclusion(f.job.result.conclusion, 'completed job');
    assertRedactedSessionPublication(f);
  });
}

for (const [form, text] of [
  [
    'inline',
    'access_token: “fixture words”，已核对订单。password=“fixture alias”，仍需复查。',
  ],
  [
    'multiline',
    'password:\n“fixture words”，已核对订单。访问凭证：\r\n\t「fixture alias」，仍需复查。',
  ],
]) {
  test(`shared credential keys keep full ${form} smart-quoted values out of the parked result and SSE`, async () => {
    const f = fixture();
    const result = {
      ...f.submitted,
      conclusion: {
        overview: text,
        caseComments: [{ caseId: f.passed.definition.id, comment: text }],
        coverageGaps: [`覆盖缺口：${text}`],
      },
    };
    await f.finish(result);
    assertRedactedJobConclusion(
      f.job.result.finalizerWriteWait.conclusion,
      'parked',
    );
    f.settle();
    await f.coordinator().tick(f.run.projectId);
    assertRedactedJobConclusion(f.job.result.conclusion, 'resumed');
    assertRedactedSessionPublication(f);
  });
}

const emptyLabelValue =
  'password:\n\n\tfixture-long-line words\n已核对订单。\n仍需复查。';
const extraCodePoints = 1000 - Array.from(`Bearer x ${emptyLabelValue}`).length;
const unquotedPadding = '🚀'.repeat(extraCodePoints);
const redactionExamples = [
  [
    'complete JSON in prose and arrays',
    [
      [
        `核对结果：{
 "credentials": {
 "username":"synthetic-actor",
 "code":"SYNTHETIC-BUNDLE-CODE",
 "password":"synthetic-password"
 },
 "status":"已核对订单"
}。`,
        '核对结果：{"credentials":"[redacted]","status":"已核对订单"}。',
      ],
      [
        '核对结果：{"one time code":"v6 fixture code","password":"fixture words","status":"done"}。',
        '核对结果：{"one time code":"[redacted]","password":"[redacted]","status":"done"}。',
      ],
      [
        '核对列表：[{"credentials":["synthetic-array-name","synthetic-array-code"],"password":[],"status":"括号 ] 和转义 \\" 正常"}]。',
        '核对列表：[{"credentials":["[redacted]"],"password":[],"status":"括号 ] 和转义 \\" 正常"}]。',
      ],
      [
        '核对状态：{"one time code":"synthetic-otp-only","status":"done"}，仍需复查。',
        '核对状态：{"one time code":"[redacted]","status":"done"}，仍需复查。',
      ],
      [
        '{"status":"password=“fixture-json 甲乙”，仍需复查。"}',
        '{"status":"password=“[redacted]”，仍需复查。"}',
      ],
      [
        'password=“{"status":"fixture-quoted-json"} fixture words”，仍需复查。',
        'password=“[redacted]”，仍需复查。',
      ],
    ],
  ],
  [
    'first nonblank unquoted value line',
    [
      [
        'password:\r\n\tv6-fixture-only123\n仍需复查。',
        'password:\r\n\t[redacted]\n仍需复查。',
      ],
      [
        `Bearer x ${unquotedPadding}${emptyLabelValue}`,
        `Bearer [redacted] ${unquotedPadding}password:\n\n\t[redacted]\n已核对订单。\n仍需复查。`,
      ],
      [
        'access_token:\r\npassword:\r\n\tfixture-next-key words\n仍需复查。',
        'access_token:[redacted]\r\npassword:\r\n\t[redacted]\n仍需复查。',
      ],
      [
        '口令：\r\tfixture-cr words\r仍需复查。',
        '口令：\r\t[redacted]\r仍需复查。',
      ],
      [
        'access_token:\n"password": fixture-quoted-label words\n应继续核对。',
        'access_token:[redacted]\n"password": [redacted]\n应继续核对。',
      ],
    ],
  ],
];

for (const deferred of [false, true]) {
  for (const [form, examples] of redactionExamples) {
    test(`the ${deferred ? 'parked and resumed' : 'direct'} finalizer redacts ${form}`, async () => {
      const f = fixture();
      const conclusion = (index) => {
        const [overview, comment, ...coverageGaps] = examples.map(
          (pair) => pair[index],
        );
        return {
          overview,
          caseComments: [{ caseId: f.passed.definition.id, comment }],
          coverageGaps,
        };
      };
      const result = { ...f.submitted, conclusion: conclusion(0) };
      const hash = hashPayload({ result, results: null, reason: null });
      if (!deferred) f.settle();
      await f.finish(result);
      assert.equal(f.job.result_hash, hash);
      assert.equal(f.lease.released, true);
      assert.equal(f.reserved(), false);
      const wait = structuredClone(f.job.result.finalizerWriteWait);
      const ticker = f.coordinator();
      const updates = () =>
        f.state.events.filter(({ type }) => type === 'session.updated');
      if (deferred) {
        assert.equal(f.job.status, 'waiting');
        assert.equal(f.job.lease_until, null);
        assert.equal(f.state.session.status, 'finalizing');
        assert.equal(f.state.session.retests[0].outcome, 'pending');
        f.advance(6000); // Still pending after the Worker lease expires.
        await ticker.tick(f.run.projectId);
        assert.equal(f.job.status, 'waiting');
        assert.equal(f.job.result_hash, hash);
        assert.deepEqual(f.job.result.finalizerWriteWait, wait);
        assert.equal(updates().length, 0);
        f.settle();
      }
      await ticker.tick(f.run.projectId);
      assert.equal(f.job.status, 'succeeded');
      assert.equal(f.job.result_hash, hash);
      assert.equal(f.job.result.finalizerWriteWait, undefined);
      assert.equal(f.run.status, 'completed');
      assert.equal(f.state.session.retests[0].outcome, 'fixed');
      const expected = conclusion(1);
      const publication = ({ status, summary, coverageGaps }) => ({
        status,
        summary,
        coverageGaps,
      });
      const expectedPublication = {
        status: 'complete',
        summary: expected.overview,
        coverageGaps: expected.coverageGaps,
      };
      assert.ok(updates().length > 0, 'expected a published conclusion');
      assert.deepEqual(
        {
          parked: wait?.conclusion,
          completed: f.job.result.conclusion,
          storedSession: publication(f.state.session),
          published: updates().map(({ payload }) => publication(payload)),
        },
        {
          parked: deferred ? expected : undefined,
          completed: expected,
          storedSession: expectedPublication,
          published: updates().map(() => expectedPublication),
        },
      );
    });
  }
}

test('tick resumes a persisted v5 wait without republishing raw or partially masked quoted credentials', async () => {
  const f = fixture();
  const result = quotedSubmission(f, false);
  const hash = hashPayload({ result, results: null, reason: null });
  await f.finish(result);
  assert.equal(f.job.status, 'waiting');
  // v5 could leave raw Chinese labels AND tails of an ASCII-valued label
  // whose opening smart quote and first word were already replaced.
  // Keep the real accepted fence, deadline and submission hash.
  const wait = f.job.result.finalizerWriteWait;
  wait.conclusion = structuredClone(result.conclusion);
  wait.conclusion.overview = wait.conclusion.overview.replace(
    '口令：“fixture words”',
    'password=[redacted] words”',
  );
  wait.conclusion.coverageGaps[0] = wait.conclusion.coverageGaps[0].replace(
    '访问凭证：「fixture alias」',
    'access_token: [redacted], alias」',
  );
  const deadline = wait.deadlineMs;
  f.advance(6000);
  const ticker = f.coordinator();
  await ticker.tick(f.run.projectId);
  assert.equal(f.job.status, 'waiting');
  assert.equal(f.job.result_hash, hash);
  assert.equal(f.job.result.finalizerWriteWait.deadlineMs, deadline);
  f.settle();
  await ticker.tick(f.run.projectId);
  assert.equal(f.job.status, 'succeeded');
  assert.equal(f.job.result_hash, hash);
  assert.equal(f.job.result.finalizerWriteWait, undefined);
  assert.equal(f.run.status, 'completed');
  assert.equal(f.state.session.retests[0].outcome, 'fixed');
  assertRedactedSessionPublication(f);
  assertRedactedJobConclusion(f.job.result.conclusion, 'resumed v5 job');
});

test('tick masks a v5 wait tail whose orphan closing quote was removed by the old cap', async () => {
  const f = fixture();
  const tail = 'access_token: “x fixture tail”';
  const gap = '🚀'.repeat(1000 - Array.from(tail).length) + tail;
  const result = {
    ...f.submitted,
    conclusion: { ...f.submitted.conclusion, coverageGaps: [gap] },
  };
  const hash = hashPayload({ result, results: null, reason: null });
  await f.finish(result);
  assert.equal(f.job.status, 'waiting');
  const old = Array.from(redactText(sanitizeText(gap)))
    .slice(0, 1000)
    .join('');
  assert.match(old, /access_token: \[redacted\] fixtu$/u);
  f.job.result.finalizerWriteWait.conclusion.coverageGaps = [old];
  f.settle();
  await f.coordinator().tick(f.run.projectId);
  assert.equal(f.job.status, 'succeeded');
  assert.equal(f.job.result_hash, hash);
  const safe = old.slice(0, -' fixtu'.length);
  assert.deepEqual(f.job.result.conclusion.coverageGaps, [safe]);
  const updates = f.state.events.filter(
    ({ type }) => type === 'session.updated',
  );
  assert.ok(updates.length > 0);
  for (const { coverageGaps } of [
    ...updates.map(({ payload }) => payload),
    f.state.session,
  ]) {
    assert.ok(coverageGaps.includes(safe));
    assert.doesNotMatch(coverageGaps.join('\n'), /fixtu/u);
  }
});

test('direct finalization rolls back publication if its lease expires during conclusion reads', async () => {
  const f = fixture();
  f.settle();
  f.beforeSessionRead(() => f.advance(6000));
  await assert.rejects(f.finish(), { code: 'LEASE_EXPIRED' });
  assert.deepEqual(f.reads, ['job/lease', 'run lock', 'recheck', 'recheck']);
  assert.equal(f.job.status, 'running');
  assert.equal(f.lease.released, false);
  assert.equal(f.reserved(), true);
  assert.equal(f.state.session.status, 'finalizing');
  assert.equal(f.state.session.retests[0].outcome, 'pending');
  assert.equal(f.state.events.length, 0);
});

for (const expiring of ['job', 'lease']) {
  test(`finish rechecks the ${expiring} expiry against the database clock after the run lock`, async () => {
    const f = fixture();
    f.settle(); // Would publish immediately if the old fence were accepted.
    if (expiring === 'job') f.lease.until += 5000;
    else f.job.lease_until = new Date(f.job.lease_until.getTime() + 5000);
    f.beforeRunLock(() => f.advance(6000));
    await assert.rejects(f.finish(), { code: 'LEASE_EXPIRED' });
    assert.deepEqual(f.reads, ['job/lease', 'run lock', 'recheck']);
    assert.equal(f.job.status, 'running');
    assert.equal(f.lease.released, false);
    assert.equal(f.reserved(), true);
    assert.equal(f.state.session.retests[0].outcome, 'pending');
    assert.equal(f.state.events.length, 0);
  });
}
