import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { appendEvent } from '@localqa/storage';
import { SessionAgent } from '../dist/session-agent.js';
import { retrySessionCases } from '../dist/session-retries.js';
import { sessionModelContext } from '../dist/session-schemas.js';
import {
  WRITE_HOLD_WAIT_MS,
  WRITE_RECONCILIATION_NOTE,
  writeReconciliationNote,
} from '../dist/write-safety.js';
import { candidate, proposal, sessionFixture } from './fixtures/session.mjs';

const entry = 'https://fixture.test/orders';
const action = (extra = {}) => ({
  taskId: randomUUID(),
  stepId: randomUUID(),
  seq: 7,
  toolName: 'click',
  kind: 'save',
  ...extra,
});
const isLedgerQuery = (sql) =>
  sql.includes('action_intents a') && sql.includes('business_write_kind');

// The shared fixture stays strict. This double returns already-ranked ledger
// rows; SQL classification, isolation and ordering belong to the ledger tests.
function fixture() {
  const f = sessionFixture({ phase: 'plan' });
  f.run.effectiveConfig.actionPolicy = 'approved_workflows';
  f.run.effectiveConfig.writeScope = ['https://fixture.test/'];
  const ledger = { cases: new Map(), findings: new Map(), peers: new Map() };
  const reads = [];
  const query = f.client.query.bind(f.client);
  f.client.query = async (sql, params = []) => {
    if (sql.startsWith('SELECT id FROM run_messages') && ledger.latestMessage)
      return { rows: [{ id: ledger.latestMessage }], rowCount: 1 };
    if (!isLedgerQuery(sql)) return query(sql, params);
    f.state.queries.push({ sql, params });
    const scope = typeof params[1] === 'string' ? 'cases' : 'findings';
    assert.equal(params[0], f.run.projectId);
    if (scope === 'cases') assert.equal(params[1], f.run.id);
    const ids = scope === 'cases' ? params[2] : params[1];
    const peers = sql.includes(
      "lower(c.document->>'retestOf')=m.member_id::text",
    );
    const read = { scope, ids, peers };
    reads.push(read);
    ledger.beforeRead?.(read);
    const byFinding = (id) => {
      const root = f.findingGroup(id) ?? id;
      const matches = (source) => (f.findingGroup(source) ?? source) === root;
      return Object.assign(
        {},
        ...[...ledger.findings]
          .filter(([source]) => matches(source))
          .map(([, hold]) => hold),
        ...(peers
          ? [...ledger.peers]
              .filter(([source]) => matches(source))
              .map(([, hold]) => hold)
          : []),
      );
    };
    const holds = new Map();
    if (scope === 'cases') {
      for (const definition of f.state.cases.values()) {
        if (definition.runId !== f.run.id) continue;
        const sources = definition.retestOf ? [definition.retestOf] : params[3];
        holds.set(
          definition.id,
          Object.assign(
            {},
            ...sources.map(byFinding),
            ledger.cases.get(definition.id),
          ),
        );
      }
    } else for (const id of ids) holds.set(id, byFinding(id));
    const rows = [...holds]
      .filter(([id]) => !ids || ids.includes(id))
      .flatMap(([subjectId, hold]) =>
        Object.entries(hold).map(([outcome, item]) => ({
          subject_id: subjectId,
          outcome,
          task_id: item.taskId,
          step_id: item.stepId,
          seq: item.seq,
          tool_name: item.toolName,
          kind: item.kind,
        })),
      );
    return { rows, rowCount: rows.length };
  };
  const apply = (decision, failureCode) =>
    f.agent.applyPlan(f.client, f.run, f.manager, decision, failureCode);
  const priorFinding = (patch = {}, runId = randomUUID()) =>
    f.addFinding(f.addCase('not_run', { runId }), {
      runId,
      triageDisposition: 'closed',
      ...patch,
    });
  return { ...f, ledger, reads, apply, priorFinding };
}

const stages = (f) => f.state.enqueued.map((job) => job.result.stage);
const inserts = (f) =>
  f.state.queries.filter(({ sql }) => sql.includes('INSERT INTO run_cases'));

function assertNoPendingGap(f, pending) {
  const gaps = f.state.session.coverageGaps.join('\n');
  assert.ok(!gaps.includes(pending.taskId), gaps);
  assert.doesNotMatch(gaps, /尚未结算|待确认|等待结算/);
}

test('the held cases do not stop sibling retry, new work at the same entry, or either exploration mode', async () => {
  const f = fixture();
  const renamed = candidate('改名的原用例');
  const {
    sourceQuote: _quote,
    locator: _locator,
    expectedValue: _value,
    ...criterion
  } = renamed.criteria[0];
  const held = f.addCase('blocked', {
    criteria: [{ ...criterion, sourceRef: 'session:planner' }],
  });
  const wait = f.addCase('inconclusive', { title: '写入待结算' });
  const sibling = f.addCase('blocked', { title: '可重跑的查询' });
  const unknown = action();
  const pending = action({ stepId: null, seq: null });
  f.ledger.cases.set(held.definition.id, { unknown });
  f.ledger.cases.set(wait.definition.id, { pending });
  await f.apply(
    proposal({
      cases: [
        renamed,
        candidate('同一页面的独立只读检查', entry, '点击查看报表'),
      ],
      retryCaseIds: [
        held.definition.id,
        wait.definition.id,
        sibling.definition.id,
      ],
      exploreTargets: [entry],
      signedOutExploreTargets: ['https://fixture.test/login'],
    }),
  );

  assert.deepEqual(stages(f), ['execute', 'execute', 'explore', 'explore']);
  const [retried, admitted, , signedOut] = f.state.enqueued;
  assert.equal(retried.case_id, sibling.definition.id);
  assert.equal(retried.attempt, 2);
  assert.equal(signedOut.result.signedOut, true);
  assert.equal(inserts(f).length, 1);
  assert.equal(
    f.state.cases.get(admitted.case_id).title,
    '同一页面的独立只读检查',
  );
  assert.deepEqual(f.state.session.history.at(-1).caseIds, [
    retried.case_id,
    admitted.case_id,
  ]);
  assert.deepEqual(f.state.session.history.at(-1).exploreTargets, [entry]);
  assert.equal(f.state.session.status, 'working');
  assert.equal(f.state.session.planningStopped, false);
  assert.equal(f.state.session.lastPlanFailure, null);
  const gaps = f.state.session.coverageGaps.join('\n');
  assert.match(gaps, /精确指纹.*改名的原用例/);
  assert.ok(
    gaps.includes(
      `用例重跑已忽略（${held.definition.id}）：${writeReconciliationNote(unknown)}`,
    ),
  );
  assertNoPendingGap(f, pending);
});

test('explicit retry rechecks only owned requested case IDs and their persisted retest sources after locking the run', async () => {
  const f = fixture();
  const source = f.priorFinding();
  const linked = f.addCase('blocked', { retestOf: source.id });
  const ready = f.addCase();
  const unrequestedSource = f.priorFinding();
  f.addCase('blocked', { retestOf: unrequestedSource.id });
  const stale = await f.agent.context(f.client, f.run);
  assert.equal(stale.retestWriteHolds, undefined);
  f.reads.length = 0;
  f.state.queries.length = 0;
  const unknown = action({ toolName: 'press', kind: 'submit' });
  f.ledger.findings.set(source.id, { unknown });
  f.ledger.findings.set(unrequestedSource.id, { unknown: action() });
  const result = await retrySessionCases(
    f.client,
    f.coordinator,
    f.run,
    stale.cases,
    [linked.definition.id, ready.definition.id, randomUUID()],
  );
  assert.deepEqual(result.caseIds, [ready.definition.id]);
  assert.ok(
    result.notes.includes(
      `用例重跑已忽略（${linked.definition.id}）：${writeReconciliationNote(unknown)}`,
    ),
  );
  assert.equal(f.reads.length, 1);
  assert.equal(f.reads[0].scope, 'cases');
  assert.deepEqual(
    new Set(f.reads[0].ids),
    new Set([linked.definition.id, ready.definition.id]),
  );
  const lock = f.state.queries.findIndex(({ sql }) =>
    /SELECT id FROM runs.*FOR UPDATE/.test(sql),
  );
  const ledgerRead = f.state.queries.findIndex(({ sql }) => isLedgerQuery(sql));
  assert.ok(lock >= 0 && lock < ledgerRead);
});

test('validated held retests are rechecked by finding before insertion, without spending slots or holding clear findings from the same run', async () => {
  const f = fixture();
  f.run.effectiveConfig.budget.maxCases = 2;
  const sourceRunId = randomUUID();
  const held = f.priorFinding({}, sourceRunId);
  const waiting = f.priorFinding({}, sourceRunId);
  const clear = f.priorFinding({}, sourceRunId);
  const unknown = action();
  const pending = action();
  let findingReads = 0;
  f.ledger.beforeRead = ({ scope }) => {
    if (scope === 'findings' && ++findingReads === 2) {
      f.ledger.findings.set(held.id, { unknown });
      f.ledger.findings.set(waiting.id, { pending });
    }
  };
  await f.apply(
    proposal({
      cases: [
        { ...candidate('未知的复测', `${entry}/unknown`), retestOf: held.id },
        {
          ...candidate('待结算的复测', `${entry}/waiting`),
          retestOf: waiting.id,
        },
        {
          ...candidate('同来源运行的清晰复测', `${entry}/clear`),
          retestOf: clear.id,
        },
        candidate('没有复测关联的独立用例', `${entry}/ordinary`),
      ],
    }),
  );
  assert.equal(findingReads, 2);
  const [insertedRetest, insertedOrdinary] = inserts(f);
  assert.equal(inserts(f).length, 2);
  assert.equal(insertedRetest.params[3].retestOf, clear.id);
  assert.equal(insertedOrdinary.params[3].retestOf, undefined);
  const rechecks = f.state.queries.filter(
    ({ sql, params }) => isLedgerQuery(sql) && Array.isArray(params[1]),
  );
  assert.deepEqual(rechecks[1].params[1], [held.id, waiting.id, clear.id]);
  assert.ok(
    f.state.queries.indexOf(rechecks[1]) <
      f.state.queries.indexOf(insertedRetest),
  );
  assert.deepEqual(stages(f), ['execute', 'execute']);
  assert.deepEqual(
    f.state.session.retests.map((r) => r.findingId),
    [clear.id],
  );
  assert.ok(
    f.state.session.coverageGaps.some(
      (gap) =>
        gap.includes('未知的复测') &&
        gap.includes(held.id) &&
        gap.includes(writeReconciliationNote(unknown)),
    ),
  );
  assertNoPendingGap(f, pending);
});

test('a planner offer removed by another run fixing it cannot dispatch a Save with the explicit link stripped', async () => {
  const f = fixture();
  f.run.effectiveConfig.budget.maxCases = 2;
  const source = f.priorFinding();
  const ordinary = candidate('保存另一笔测试订单', entry, '点击保存');
  const decision = proposal({
    cases: [
      { ...ordinary, summary: '模型对旧订单的显式复测', retestOf: source.id },
      ordinary,
      candidate('独立查询', entry, '点击查看报表'),
    ],
  });
  const advertised = sessionModelContext(
    await f.agent.context(f.client, f.run),
  );
  assert.equal(advertised.retestFindings[0].id, source.id);
  assert.equal(advertised.retestFindings[0].writeReconciliation, undefined);

  // Another run commits its fix after the model was offered the Finding but
  // before applyPlan rereads eligible targets. There is still no ledger hold.
  f.state.otherRetests = [{ findingId: source.id, outcome: 'fixed' }];
  assert.equal(
    (await f.agent.context(f.client, f.run)).retestFindings,
    undefined,
  );
  await f.apply(decision);

  assert.deepEqual(stages(f), ['execute', 'execute']);
  assert.deepEqual(
    inserts(f).map(({ params }) => [params[3].title, params[3].retestOf]),
    [
      [ordinary.title, undefined],
      ['独立查询', undefined],
    ],
  );
  assert.equal(inserts(f)[0].params[3].summary, ordinary.summary);
  assert.ok(
    f.state.session.coverageGaps.some(
      (gap) =>
        gap.includes(source.id) && /用例未派发.*不在待复测列表/.test(gap),
    ),
  );
  assert.equal(f.state.session.retests, undefined);
  assert.equal(f.state.session.writeWait, undefined);
});

test('a dedicated retest of an explicit suspected finding holds an unlinked replacement, not a clear linked retest or exploration', async () => {
  const f = fixture();
  const held = f.priorFinding({ triageDisposition: 'open' });
  const clear = f.priorFinding();
  f.run.effectiveConfig.taskIntent = 'reproduce';
  f.run.effectiveConfig.retestFindingIds = [held.id, clear.id];
  const unknown = action({ kind: 'create' });
  f.ledger.findings.set(held.id, { unknown });
  const model = sessionModelContext(await f.agent.context(f.client, f.run));
  const requested = model.retestFindings.find((r) => r.id === held.id);
  assert.equal(requested.requested, true);
  assert.deepEqual(requested.writeReconciliation.unknown, {
    ...unknown,
    note: writeReconciliationNote(unknown),
  });
  await f.apply(
    proposal({
      cases: [
        candidate('省略来源的复测'),
        {
          ...candidate('有清晰来源的复测', `${entry}/clear`),
          retestOf: clear.id,
        },
      ],
      exploreTargets: [entry],
    }),
  );
  assert.deepEqual(stages(f), ['execute', 'explore']);
  assert.deepEqual(
    inserts(f).map(({ params }) => params[3].retestOf),
    [clear.id],
  );
  assert.ok(
    f.state.session.coverageGaps.some(
      (gap) =>
        gap.includes('省略来源的复测') &&
        gap.includes(held.id) &&
        gap.includes(WRITE_RECONCILIATION_NOTE),
    ),
  );
  assert.equal(f.state.session.planningStopped, false);
});

test('a flow run holds only the candidate linked to a requested finding, not unrelated unlinked cases', async () => {
  const f = fixture();
  const held = f.priorFinding({ triageDisposition: 'open' });
  const unselected = f.priorFinding();
  f.run.effectiveConfig.retestFindingIds = [held.id, unselected.id];
  const unknown = action();
  f.ledger.findings.set(held.id, { unknown });
  f.ledger.findings.set(unselected.id, { pending: action() });
  await f.apply(
    proposal({
      cases: [
        { ...candidate('明确关联的复测'), retestOf: held.id },
        candidate('同入口的独立检查', entry, '点击查看报表'),
      ],
      exploreTargets: [entry],
    }),
  );
  assert.deepEqual(f.reads.at(-1), {
    scope: 'findings',
    ids: [held.id],
    peers: true,
  });
  assert.deepEqual(stages(f), ['execute', 'explore']);
  assert.equal(inserts(f).length, 1);
  const inserted = inserts(f)[0].params[3];
  assert.equal(inserted.title, '同入口的独立检查');
  assert.equal(inserted.retestOf, undefined);
  assert.equal(f.state.enqueued[0].case_id, inserted.id);
  assert.equal(f.state.session.retests, undefined);
  assert.ok(
    f.state.session.coverageGaps.some(
      (gap) =>
        gap.includes('明确关联的复测') &&
        gap.includes(held.id) &&
        gap.includes(writeReconciliationNote(unknown)),
    ),
  );
  assert.equal(f.state.session.planningStopped, false);
});

test('an unrelated child completion is reviewed while a different case write is still pending', async () => {
  const f = fixture();
  const waiting = f.addCase('not_run');
  const sibling = f.addCase('not_run');
  const pending = action();
  const heldJob = f.addJob(waiting.definition.id, { status: 'running' });
  const siblingJob = f.addJob(sibling.definition.id, { status: 'running' });
  f.ledger.cases.set(waiting.definition.id, { pending });
  await f.apply(proposal({ action: 'finish' }));
  assert.equal(f.state.session.status, 'finalizing');
  assert.equal(f.state.session.planningStopped, false);
  f.manager.status = siblingJob.status = 'succeeded';
  f.addAttempt(sibling.definition, { job: siblingJob, outcome: 'passed' });
  f.reads.length = 0;
  await f.agent.advance(f.client, f.run, [f.manager, heldJob, siblingJob]);
  assert.deepEqual(stages(f), ['plan']);
  assert.deepEqual(
    f.reads,
    [],
    'advance must not use a pending watermark guard',
  );
  assert.equal(f.state.session.round, 2);
  assert.deepEqual(f.state.session.reviewedTaskIds, [siblingJob.id]);
  assertNoPendingGap(f, pending);
});

test('technical fallbacks and plan-only storage do not depend on a source hold', async (t) => {
  for (const round of [1, 2]) {
    await t.test(`invalid plan at round ${round}`, async () => {
      const f = fixture();
      const source = f.priorFinding();
      f.run.effectiveConfig.taskIntent = 'reproduce';
      f.run.effectiveConfig.retestFindingIds = [source.id];
      f.ledger.findings.set(source.id, { unknown: action() });
      f.state.session.round = f.manager.result.sessionRound = round;
      await f.apply(undefined, 'MODEL_OUTPUT_TRUNCATED');
      assert.deepEqual(stages(f), [round === 1 ? 'explore' : 'execute']);
      assert.equal(f.state.session.planningStopped, false);
      if (round === 2) {
        const [job] = f.state.enqueued;
        const smoke = f.state.cases.get(job.case_id);
        f.addAttempt(smoke, { job, outcome: 'passed' });
        const model = sessionModelContext(
          await f.agent.context(f.client, f.run),
        );
        assert.equal(model.cases[0].outcome, 'passed');
        assert.equal(model.cases[0].writeReconciliation, undefined);
        await finish(f);
        assert.deepEqual(
          f.state.session.retests.map(({ caseId, outcome }) => [
            caseId,
            outcome,
          ]),
          [[null, 'inconclusive']],
        );
        assert.equal(f.currentCase(smoke).outcome, 'passed');
      }
    });
  }
  await t.test('plan only', async () => {
    const f = fixture();
    const source = f.priorFinding();
    f.run.effectiveConfig.taskIntent = 'plan';
    f.ledger.findings.set(source.id, { unknown: action() });
    await f.apply(
      proposal({ cases: [{ ...candidate(), retestOf: source.id }] }),
    );
    assert.deepEqual(stages(f), []);
    assert.equal(inserts(f)[0].params[3].retestOf, source.id);
    assert.equal(f.state.session.retests, undefined);
    assert.equal(f.state.session.planningStopped, true);
  });
});

test('model compaction retains case-level actions, held findings and parallel planner diagnostics', async () => {
  const f = fixture();
  const held = f.addCase();
  const sibling = f.addCase();
  const unknown = action();
  const pending = action({
    toolName: 'press',
    seq: null,
    stepId: null,
    kind: 'submit',
  });
  f.ledger.cases.set(held.definition.id, { unknown, pending });
  for (let i = 0; i < 11; i++) f.priorFinding();
  const finding = f.priorFinding();
  f.ledger.findings.set(finding.id, { pending });
  f.state.session.invalidPlanStreak = 1;
  f.state.session.lastPlanFailure = {
    reasonCode: 'EMPTY_DISPATCH',
    schemaErrors: [],
  };
  const refusal = '用例未派发：仍需合理拆分';
  f.state.session.coverageGaps = [refusal];
  const context = await f.agent.context(f.client, f.run);
  // Transport may serialize Work; the scoped holds must survive as data.
  const wire = JSON.parse(JSON.stringify(context));
  assert.deepEqual(wire.caseWriteHolds, {
    [held.definition.id]: { unknown, pending },
  });
  const projection = sessionModelContext({
    ...wire,
    cases: [context.cases[0], ...Array(150).fill(context.cases[1])],
  });
  assert.equal(
    projection.sessionState.coverageGaps,
    undefined,
    'should reach full compaction',
  );
  assert.equal(
    projection.writeReconciliation,
    undefined,
    'there is no run-wide hold',
  );
  assert.deepEqual(projection.cases[0].writeReconciliation, {
    unknown: { ...unknown, note: writeReconciliationNote(unknown) },
    pending,
  });
  assert.equal(projection.cases[1].caseId, sibling.definition.id);
  assert.equal(projection.cases[1].writeReconciliation, undefined);
  assert.equal(projection.cases[0].report.reasonCode, held.verdict.reasonCode);
  assert.deepEqual(projection.previousPlanRejected.dispatchNotes, [refusal]);
  assert.deepEqual(
    projection.retestFindings.find((r) => r.id === finding.id)
      .writeReconciliation,
    { pending },
  );
  assert.match(
    projection.writeReconciliationGuidance,
    /换名重放.*只读检查.*人工核对.*其他用例不受影响/,
  );
});

test('a held case no longer presents an earlier pass as the current planner result', async () => {
  const f = fixture();
  const held = f.addCase('passed');
  const clear = f.addCase('passed');
  f.ledger.cases.set(held.definition.id, { unknown: action() });
  const context = await f.agent.context(f.client, f.run);
  const projection = sessionModelContext(context, 'summarize');
  const byId = new Map(projection.cases.map((c) => [c.caseId, c]));
  assert.equal(byId.get(held.definition.id).outcome, 'inconclusive');
  assert.equal(byId.get(held.definition.id).report, null);
  assert.equal(byId.get(clear.definition.id).outcome, 'passed');
  assert.equal(
    context.cases.find((c) => c.definition.id === held.definition.id).verdict
      .status,
    'passed',
  );
});

test('a held explicitly requested finding remains visible after it was claimed', async () => {
  const f = fixture();
  const source = f.priorFinding({ triageDisposition: 'open' });
  const linked = f.addCase('not_run', { retestOf: source.id });
  f.run.effectiveConfig.retestFindingIds = [source.id];
  f.state.session.retests = [
    {
      findingId: source.id,
      title: source.title,
      caseId: linked.definition.id,
      outcome: 'pending',
      recurrenceFindingId: null,
    },
  ];
  const pending = action();
  f.ledger.findings.set(source.id, { pending });
  const projection = sessionModelContext(
    await f.agent.context(f.client, f.run),
  );
  assert.equal(projection.retestFindings, undefined);
  assert.deepEqual(projection.requestedRetestWriteHolds, [
    {
      findingId: source.id,
      writeReconciliation: { pending },
    },
  ]);
  assert.equal(projection.cases[0].retestOf, source.id);
  assert.deepEqual(projection.cases[0].retestSourceWriteReconciliation, {
    pending,
  });
});

test('final conclusion filters case comments for case ids outside the current session', async () => {
  const f = fixture();
  const known = f.addCase('passed');
  const unknownCaseId = randomUUID();
  await f.agent.conclude(f.client, f.run, {
    overview: '最终结果以实际用例记录为准',
    caseComments: [
      { caseId: known.definition.id, comment: '合法用例备注' },
      { caseId: unknownCaseId, comment: '模型生成的未知 id' },
    ],
    coverageGaps: [],
  });
  assert.equal(f.state.session.status, 'complete');
  assert.equal(f.state.session.summary, '最终结果以实际用例记录为准');
  assert.equal(JSON.stringify(f.state.session).includes(unknownCaseId), false);
});

test('closure projects unknown but does not persist a pending-only downgrade of a completed retest', async (t) => {
  for (const scope of ['case', 'source'])
    for (const status of ['unknown', 'pending'])
      await t.test(`${scope}: ${status}`, async () => {
        const f = fixture();
        const source = f.priorFinding({ title: '受影响的复测来源' });
        const sibling = f.priorFinding(
          { title: '同一来源运行的独立问题' },
          source.runId,
        );
        const affected = f.addCase('passed', { retestOf: source.id });
        const unaffected = f.addCase('passed', { retestOf: sibling.id });
        f.state.session.retests = [
          [source, affected],
          [sibling, unaffected],
        ].map(([finding, record]) => ({
          findingId: finding.id,
          title: finding.title,
          caseId: record.definition.id,
          outcome: 'fixed', // a genuine decision, stored before the late hold
          recurrenceFindingId: null,
        }));
        const item = action();
        if (scope === 'case')
          f.ledger.cases.set(affected.definition.id, { [status]: item });
        else f.ledger.findings.set(source.id, { [status]: item });
        const attempts = structuredClone(f.state.attempts);

        await f.agent.conclude(f.client, f.run, {
          overview: '复测结果',
          caseComments: [],
          coverageGaps: [],
        });

        assert.deepEqual(
          f.state.session.retests.map(({ caseId, outcome }) => [
            caseId,
            outcome,
          ]),
          [
            [
              affected.definition.id,
              status === 'unknown' ? 'inconclusive' : 'fixed',
            ],
            [unaffected.definition.id, 'fixed'],
          ],
        );
        assert.deepEqual(f.state.attempts, attempts);
        const published = f.state.events
          .filter(({ type }) => type === 'session.updated')
          .at(-1).payload;
        assert.deepEqual(
          published.retests.map(({ outcome }) => outcome),
          ['inconclusive', 'fixed'],
        );
        if (status === 'unknown') {
          assert.ok(
            f.state.session.coverageGaps.includes(
              `已修复问题复测没有结论：${source.title}`,
            ),
          );
          assert.ok(
            f.state.session.coverageGaps.includes(
              `用例（${affected.definition.id}）：${writeReconciliationNote(item)}`,
            ),
          );
        } else {
          assertNoPendingGap(f, item);
          assert.ok(
            !f.state.session.coverageGaps.some((gap) =>
              gap.includes('复测没有结论'),
            ),
          );
        }
      });
});

for (const [caseOutcome, expected] of [
  ['passed', 'fixed'],
  ['issue_found', 'recurred'],
]) {
  test(`a new ${expected} assertion is withheld while the exact source write is pending`, async () => {
    const f = fixture();
    const source = f.priorFinding();
    const linked = f.addCase(caseOutcome, { retestOf: source.id });
    const row = {
      findingId: source.id,
      title: source.title,
      caseId: linked.definition.id,
      outcome: 'pending',
      recurrenceFindingId: null,
    };
    f.state.session.retests = [row];
    f.ledger.findings.set(source.id, { pending: action() });
    const result = {
      overview: '已经验证有确定结论',
      caseComments: [],
      coverageGaps: [],
    };
    const before = structuredClone(f.state.session);
    assert.equal(
      await f.agent.conclude(f.client, f.run, result, performance.now() + 1000),
      'write_pending',
    );
    assert.deepEqual(
      f.state.session,
      before,
      'no conclusion is persisted on a wait poll',
    );
    await f.agent.conclude(f.client, f.run, result, performance.now() - 1);
    assert.equal(f.state.session.retests[0].outcome, 'inconclusive');
    assert.equal(f.state.session.retests[0].recurrenceFindingId, null);
    assert.ok(!f.state.session.summary.includes(result.overview));
    f.ledger.findings.clear();
    await f.agent.finishRun(f.client, f.run, 'normal');
    assert.equal(
      f.state.session.retests[0].outcome,
      'inconclusive',
      'no new attempt confirmed the result after the waiting deadline',
    );
    assert.equal(
      f.currentCase(linked.definition).outcome,
      caseOutcome,
      'historical evidence unchanged',
    );
  });
}

test('conclusion and direct finish keep the unknown ledger gap with its case, but not transient pending', async () => {
  const f = fixture();
  const held = f.addCase();
  const waiting = f.addCase();
  const unknown = action();
  const pending = action({ toolName: 'press', kind: 'submit' });
  f.ledger.cases.set(held.definition.id, { unknown });
  f.ledger.cases.set(waiting.definition.id, { pending });
  const gaps = Array.from({ length: 100 }, (_, i) => `先前的覆盖缺口 ${i}`);
  const expected = `用例（${held.definition.id}）：${writeReconciliationNote(unknown)}`;
  f.state.session.coverageGaps = gaps;
  const work = sessionModelContext(
    await f.agent.context(f.client, f.run),
    'summarize',
  );
  assert.match(
    work.writeReconciliationGuidance,
    /unknown.*覆盖缺口.*pending.*不写入长期覆盖缺口/,
  );
  await f.agent.conclude(f.client, f.run, {
    overview: '仅报告可核实的结果',
    caseComments: [{ caseId: held.definition.id, comment: '写入已经验证' }],
    coverageGaps: [],
  });
  assert.equal(f.state.session.coverageGaps.length, 100);
  assert.equal(f.state.session.coverageGaps[0], expected);
  assert.deepEqual(f.currentCase(held.definition).verdict, held.verdict);
  assertNoPendingGap(f, pending);

  f.state.session.coverageGaps = gaps;
  await f.agent.finishRun(f.client, f.run, 'worker_failure');
  assert.equal(f.state.session.coverageGaps.length, 100);
  assert.equal(f.state.session.coverageGaps[0], expected);
  assertNoPendingGap(f, pending);
});

const retest = (source, ...args) => ({
  ...candidate(...args),
  retestOf: source.id,
});
const advance = (f) =>
  f.agent.advance(f.client, f.run, [...f.state.jobs.values()]);
const finish = (f, overview = '全部用例通过，保存成功', deadline) =>
  f.agent.conclude(
    f.client,
    f.run,
    {
      overview,
      caseComments: [],
      coverageGaps: [],
    },
    deadline,
  );
const retestRow = (source, record, outcome = 'pending') => ({
  findingId: source.id,
  title: source.title,
  caseId: record.definition.id,
  outcome,
  recurrenceFindingId: null,
});
const publishedRetest = (f) =>
  f.state.events.filter(({ type }) => type === 'session.updated').at(-1).payload
    .retests[0];
const recordCaseResult = (f, record) =>
  appendEvent(f.client, f.run.projectId, f.run.id, 'case.result', record);
const clock = (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  return (ms) => {
    now += ms;
  };
};

test('a held retest occupies neither dedup key, case slot, nor the link on a second candidate for the same Finding', async () => {
  const f = fixture();
  f.run.effectiveConfig.budget.maxCases = 2;
  const held = f.priorFinding();
  const clear = f.priorFinding({}, held.runId);
  const unknown = action();
  f.ledger.findings.set(held.id, { unknown });
  await f.apply(
    proposal({
      cases: [
        retest(held, '同一标题', entry, '点击保存'),
        retest(held, '仍有明确关联的第二案', entry, '点击提交'),
        retest(clear, '同一标题', entry, '查看报表'),
        candidate('同指纹的普通案', entry, '点击保存'),
      ],
    }),
  );
  const definitions = inserts(f).map(({ params }) => params[3]);
  assert.deepEqual(
    definitions.map(({ title, retestOf }) => [title, retestOf]),
    [
      ['同一标题', clear.id],
      ['同指纹的普通案', undefined],
    ],
  );
  assert.equal(stages(f).filter((stage) => stage === 'execute').length, 2);
  assert.equal(
    f.state.session.coverageGaps.filter((gap) => gap.includes(unknown.taskId))
      .length,
    2,
  );
});

test('an unoffered explicit ID with a known hold is not silently converted into an ordinary case', async () => {
  const f = fixture();
  const held = f.priorFinding({ triageDisposition: 'open' });
  const unknown = action();
  f.ledger.findings.set(held.id, { unknown });
  assert.equal(
    (await f.agent.context(f.client, f.run)).retestFindings,
    undefined,
  );
  await f.apply(
    proposal({
      cases: [retest(held), candidate('普通检查', entry, '点击查看报表')],
    }),
  );
  assert.deepEqual(
    inserts(f).map(({ params }) => params[3].title),
    ['普通检查'],
  );
  assert.ok(
    f.state.session.coverageGaps.some(
      (gap) => gap.includes(held.id) && gap.includes(unknown.taskId),
    ),
  );
});

test('same-run aliases resolve requested IDs, admission peers and claimed links to the retained Finding', async () => {
  const f = fixture();
  const root = f.priorFinding();
  const alias = f.priorFinding(
    { duplicateOf: root.id, triageDisposition: 'duplicate' },
    root.runId,
  );
  f.run.effectiveConfig.taskIntent = 'reproduce';
  f.run.effectiveConfig.retestFindingIds = [alias.id.toUpperCase(), root.id];
  const context = await f.agent.context(f.client, f.run);
  assert.deepEqual(context.requestedRetestFindingIds, [root.id]);
  assert.deepEqual(
    context.retestFindings.map(({ finding }) => finding.id),
    [root.id],
  );
  assert.equal(context.retestFindingAliases[alias.id], root.id);
  f.ledger.peers.set(alias.id, { unknown: action() });
  await f.apply(proposal({ cases: [retest({ id: alias.id.toUpperCase() })] }));
  assert.equal(inserts(f).length, 0);
  assert.ok(
    f.state.session.coverageGaps.some(
      (gap) => gap.includes(root.id) && gap.includes(WRITE_RECONCILIATION_NOTE),
    ),
  );

  f.ledger.peers.clear();
  await f.apply(
    proposal({
      cases: [
        retest({ id: alias.id.toUpperCase() }),
        retest(root, '不同标题', entry, '另一测试动作'),
      ],
    }),
  );
  const [inserted] = inserts(f);
  assert.equal(inserts(f).length, 1);
  assert.equal(inserted.params[3].retestOf, root.id);
  assert.deepEqual(
    f.state.session.retests.map(({ findingId }) => findingId),
    [root.id],
  );
  // An old stored row or incoming proposal using the alias shares the claim.
  f.state.session.retests[0].findingId = alias.id;
  await f.apply(
    proposal({ cases: [retest(root, '跨轮换名', entry, '新动作')] }),
  );
  assert.equal(inserts(f).length, 1);
});

test('pending-only admission waits over ticks and schedules exactly one review on settlement', async (t) => {
  const tick = clock(t);
  const f = fixture();
  const source = f.priorFinding();
  f.run.effectiveConfig.taskIntent = 'reproduce';
  f.run.effectiveConfig.retestFindingIds = [source.id];
  const pending = action();
  f.ledger.findings.set(source.id, { pending });
  await f.apply(proposal({ cases: [retest(source)] }));
  f.manager.status = 'succeeded';
  const wait = structuredClone(f.state.session.writeWait);
  assert.deepEqual(wait.findingIds, [source.id]);
  assert.equal(Date.parse(wait.deadlineAt) - Date.now(), WRITE_HOLD_WAIT_MS);
  assert.equal(f.state.session.lastPlanFailure, null);
  assert.equal(f.state.session.invalidPlanStreak, 0);
  assert.equal(f.state.session.status, 'working');
  assert.equal(f.state.session.retests, undefined);
  f.reads.length = 0;
  for (let i = 0; i < 3; i++) {
    tick(100);
    await advance(f);
    assert.deepEqual(stages(f), []);
    assert.deepEqual(f.state.session.writeWait, wait);
  }
  assert.ok(
    f.reads.length > 0 &&
      f.reads.every(
        ({ scope, ids }) =>
          scope === 'findings' && ids.length === 1 && ids[0] === source.id,
      ),
  );
  f.ledger.findings.delete(source.id);
  await advance(f);
  await advance(f);
  assert.deepEqual(stages(f), ['plan']);
  const planner = f.state.enqueued[0];
  assert.equal(planner.result.sessionRound, 2);
  assert.deepEqual(f.state.session.writeWait, { ...wait, findingIds: [] });
  await f.agent.applyPlan(
    f.client,
    f.run,
    planner,
    proposal({ cases: [retest(source)] }),
  );
  assert.deepEqual(stages(f), ['plan', 'execute']);
  assert.equal(inserts(f)[0].params[3].retestOf, source.id);
  assertNoPendingGap(f, pending);
});

test('finishing without nominating a named read-only retest waits, then dispatches it when the exact hold clears', async (t) => {
  const f = fixture();
  f.run.effectiveConfig.actionPolicy = 'non_submitting';
  f.run.effectiveConfig.taskIntent = 'reproduce';
  const source = f.priorFinding({ triageDisposition: 'open' });
  f.run.effectiveConfig.retestFindingIds = [source.id];
  f.ledger.findings.set(source.id, { pending: action() });
  f.manager.status = 'succeeded';
  f.state.session.status = 'finalizing';
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const jobs = [...f.state.jobs.values()];
  await f.agent.advance(f.client, f.run, jobs);
  assert.deepEqual(stages(f), []);
  assert.deepEqual(f.state.session.writeWait.findingIds, [source.id]);
  t.mock.timers.tick(100);
  f.ledger.findings.clear();
  await f.agent.advance(f.client, f.run, jobs);
  assert.deepEqual(stages(f), ['plan']);
  await f.agent.applyPlan(
    f.client,
    f.run,
    f.state.enqueued[0],
    proposal({ cases: [retest(source)] }),
  );
  assert.deepEqual(stages(f), ['plan', 'execute']);
  assert.equal(f.state.session.retests[0].findingId, source.id);
});

test('timing out a selected retest does not consume a slot, restart the wait on sibling review, or stop other child tasks', async (t) => {
  const tick = clock(t);
  const f = fixture();
  const source = f.priorFinding();
  const clear = f.priorFinding({}, source.runId);
  f.run.effectiveConfig.taskIntent = 'reproduce';
  f.run.effectiveConfig.retestFindingIds = [source.id, clear.id];
  const pending = action();
  f.ledger.findings.set(source.id, { pending });
  const held = retest(source, '等待原保存');
  await f.apply(
    proposal({
      cases: [held, retest(clear, '独立复测', entry, '查询订单')],
      exploreTargets: [entry],
    }),
  );
  f.manager.status = 'succeeded';
  const [sibling, explorer] = f.state.enqueued;
  explorer.status = 'succeeded';
  const deadline = f.state.session.writeWait.deadlineAt;
  tick(WRITE_HOLD_WAIT_MS - 1);
  await advance(f);
  const firstReview = f.state.enqueued.at(-1);
  assert.equal(firstReview.result.stage, 'plan');
  await f.agent.applyPlan(
    f.client,
    f.run,
    firstReview,
    proposal({ cases: [held] }),
  );
  firstReview.status = 'succeeded';
  assert.equal(f.state.session.writeWait.deadlineAt, deadline);
  assert.equal(f.state.session.lastPlanFailure, null);
  assert.equal(inserts(f).length, 1);

  tick(1);
  await advance(f);
  const skipped = f.state.session.retests.find(
    (r) => r.findingId === source.id,
  );
  assert.deepEqual(skipped, {
    findingId: source.id,
    title: source.title,
    caseId: null,
    outcome: 'inconclusive',
    recurrenceFindingId: null,
  });
  assert.deepEqual(stages(f), ['execute', 'explore', 'plan']);
  assert.deepEqual(f.state.session.writeWait.findingIds, []);
  assert.ok(
    f.state.session.coverageGaps.some(
      (gap) => gap.includes('等待时限') && gap.includes(source.id),
    ),
  );
  assertNoPendingGap(f, pending);

  sibling.status = 'succeeded';
  f.addAttempt(f.state.cases.get(sibling.case_id), {
    job: sibling,
    outcome: 'passed',
  });
  await advance(f);
  const lastReview = f.state.enqueued.at(-1);
  assert.equal(lastReview.result.stage, 'plan');
  await f.agent.applyPlan(
    f.client,
    f.run,
    lastReview,
    proposal({ action: 'finish' }),
  );
  lastReview.status = 'succeeded';
  await advance(f);
  assert.equal(stages(f).at(-1), 'finalize');
  await finish(f);
  assert.equal(f.state.session.writeWait, undefined);
  assert.deepEqual(
    f.state.session.retests.map(({ findingId, outcome }) => [
      findingId,
      outcome,
    ]),
    [
      [clear.id, 'fixed'],
      [source.id, 'inconclusive'],
    ],
  );
  assert.doesNotMatch(f.state.session.summary, /全部用例通过|保存成功/);
});

test('a pending named source can turn unknown before deadline without restarting or leaving a pending retest row', async (t) => {
  clock(t);
  const f = fixture();
  const source = f.priorFinding({ triageDisposition: 'open' });
  f.run.effectiveConfig.taskIntent = 'reproduce';
  f.run.effectiveConfig.retestFindingIds = [source.id];
  // Model follows the hold guidance and never proposes the source. The
  // finalization check still prevents closing it as if it were simply skipped.
  f.ledger.findings.set(source.id, { pending: action() });
  await f.apply(proposal({ action: 'finish' }));
  f.manager.status = 'succeeded';
  await advance(f);
  assert.deepEqual(stages(f), []);
  assert.deepEqual(f.state.session.writeWait.findingIds, [source.id]);
  const unknown = action();
  f.ledger.findings.set(source.id, { unknown });
  await advance(f);
  assert.deepEqual(stages(f), ['finalize']);
  assert.deepEqual(
    f.state.session.retests.map(({ caseId, outcome }) => [caseId, outcome]),
    [[null, 'inconclusive']],
  );
  assert.ok(
    f.state.session.coverageGaps.some((gap) => gap.includes(unknown.taskId)),
  );
  await f.agent.finishRun(f.client, f.run, 'normal');
  assert.equal(f.state.session.writeWait, undefined);
});

test('finalization gives an actual linked retest a bounded later-source wait without rewriting its earlier recurrence', async (t) => {
  const tick = clock(t);
  const f = fixture();
  const source = f.priorFinding();
  const record = f.addCase('issue_found', { retestOf: source.id });
  const found = f.addFinding(record, {
    recurrenceOf: source.id,
    status: 'confirmed',
    reproductionRef: randomUUID(),
  });
  f.state.session.retests = [
    {
      findingId: source.id,
      title: source.title,
      caseId: record.definition.id,
      outcome: 'recurred',
      recurrenceFindingId: found.id,
    },
  ];
  f.state.session.summary = '已确认问题再次发生，保存成功';
  f.state.session.reviewedTaskIds = [f.state.attempts.at(-1).jobId];
  f.manager.status = 'succeeded';
  const pending = action();
  f.ledger.findings.set(source.id, { pending });
  const work = sessionModelContext(
    await f.agent.context(f.client, f.run),
    'plan',
  );
  assert.equal(work.cases[0].report, null);
  assert.equal(work.cases[0].outcome, 'inconclusive');
  assert.equal(work.sessionState.retests[0].outcome, 'inconclusive');
  assert.equal(work.findings[0].recurrenceOf, undefined);
  assert.equal(work.findings[0].historicalWriteEvidence, true);
  assert.doesNotMatch(work.sessionState.summary, /再次发生|保存成功/);
  await advance(f);
  assert.deepEqual(f.state.session.writeWait.reportCaseIds, [
    record.definition.id,
  ]);
  assert.deepEqual(stages(f), []);
  tick(WRITE_HOLD_WAIT_MS);
  await advance(f);
  assert.deepEqual(stages(f), ['finalize']);
  assert.equal(f.state.session.retests[0].outcome, 'recurred');
  await finish(f);
  assert.equal(f.state.session.writeWait, undefined);
  assert.equal(f.state.session.retests[0].outcome, 'recurred');
  assert.equal(f.state.session.retests[0].recurrenceFindingId, found.id);
  assert.doesNotMatch(f.state.session.summary, /全部用例通过|保存成功/);
  assertNoPendingGap(f, pending);
  f.ledger.findings.delete(source.id);
  assert.equal(
    sessionModelContext(await f.agent.context(f.client, f.run)).sessionState
      .retests[0].outcome,
    'recurred',
  );
  assert.equal(f.state.findings.get(found.id).document.status, 'confirmed');
  assert.deepEqual(f.currentCase(record.definition).verdict, record.verdict);
});

test('a peer starting after a passed case prevents the first fix in planner, session.updated and conclude', async () => {
  const f = fixture();
  const source = f.priorFinding();
  const passed = f.addCase('passed', { retestOf: source.id });
  const sibling = f.addCase('passed');
  f.state.session.retests = [retestRow(source, passed)];
  const pending = action();
  f.ledger.peers.set(source.id, { pending });

  const context = await f.agent.context(f.client, f.run);
  assert.equal(context.caseWriteHolds, undefined);
  assert.deepEqual(context.caseDecisionWriteHolds, {
    [passed.definition.id]: { pending },
  });
  const view = sessionModelContext(context);
  assert.equal(view.sessionState.retests[0].outcome, 'pending');
  assert.equal(
    view.cases.find((c) => c.caseId === passed.definition.id).report,
    null,
  );
  assert.equal(
    view.cases.find((c) => c.caseId === sibling.definition.id).outcome,
    'passed',
  );
  await f.apply(proposal({ action: 'finish' }));
  assert.equal(f.state.session.retests[0].outcome, 'pending');
  assert.equal(publishedRetest(f).outcome, 'pending');
  const before = structuredClone(f.state.session);
  assert.equal(
    await finish(f, undefined, Number.MAX_SAFE_INTEGER),
    'write_pending',
  );
  assert.deepEqual(f.state.session, before);

  f.ledger.peers.clear();
  await finish(f, '当前复测已核实', Number.MAX_SAFE_INTEGER);
  assert.equal(publishedRetest(f).outcome, 'fixed');
  assert.equal(publishedRetest(f).verdictId, passed.verdict.id);
  assert.deepEqual(f.currentCase(passed.definition), passed);
});

for (const settled of [false, true])
  test(`a first recurrence is not linked under its pending peer (${settled ? 'settlement' : 'timeout'})`, async () => {
    const f = fixture();
    const source = f.priorFinding();
    const issue = f.addCase('issue_found', { retestOf: source.id });
    const observed = f.addFinding(issue);
    f.state.session.retests = [retestRow(source, issue)];
    f.ledger.peers.set(source.id, { pending: action() });
    await f.apply(
      proposal({
        action: 'finish',
        duplicateFindings: [
          { findingId: observed.id, sameAs: source.id, reason: '再次出现' },
        ],
      }),
    );
    assert.equal(publishedRetest(f).outcome, 'pending');
    assert.equal(
      f.state.findings.get(observed.id).document.recurrenceOf,
      undefined,
    );
    assert.equal(
      await finish(f, undefined, Number.MAX_SAFE_INTEGER),
      'write_pending',
    );
    if (settled) f.ledger.peers.clear();
    await finish(f, '复测结果', -1);
    assert.equal(
      publishedRetest(f).outcome,
      settled ? 'recurred' : 'inconclusive',
    );
    assert.equal(
      publishedRetest(f).recurrenceFindingId,
      settled ? observed.id : null,
    );
    assert.equal(
      f.state.findings.get(observed.id).document.recurrenceOf,
      settled ? source.id : undefined,
    );
    assert.deepEqual(f.currentCase(issue.definition), issue);
  });

test('tick freezes the first retest verdict at 15 s before settlement, even across restart and model compaction', async (t) => {
  const tick = clock(t);
  const f = fixture();
  const source = f.priorFinding();
  const passed = f.addCase('passed', { retestOf: source.id });
  f.state.session.retests = [retestRow(source, passed)];
  f.state.session.reviewedTaskIds = [f.state.attempts.at(-1).jobId];
  f.manager.status = 'succeeded';
  f.ledger.findings.set(source.id, { pending: action() });
  await advance(f);
  assert.deepEqual(f.state.session.writeWait.reportCaseIds, [
    passed.definition.id,
  ]);
  const deadlineAt = f.state.session.writeWait.deadlineAt;
  assert.equal(Date.parse(deadlineAt) - Date.now(), 15_000);
  tick(14_999);
  await advance(f);
  assert.deepEqual(stages(f), []);
  assert.equal(publishedRetest(f).outcome, 'pending');
  tick(1);
  await advance(f);
  assert.deepEqual(stages(f), ['finalize']);
  assert.equal(publishedRetest(f).outcome, 'inconclusive');
  assert.equal(publishedRetest(f).verdictId, passed.verdict.id);
  assert.deepEqual(f.state.session.writeWait.reportCaseIds, []);
  assert.ok(
    f.state.session.coverageGaps.some(
      (gap) => gap.includes('等待时限') && gap.includes(source.id),
    ),
  );

  // Pending clears only after the timeout tick committed; the finalizer
  // gets freshly read state (no process-local record of the timeout).
  tick(250);
  f.ledger.findings.clear();
  const restarted = { ...f, agent: new SessionAgent(f.coordinator) };
  const context = await restarted.agent.context(f.client, f.run);
  assert.equal(context.caseWriteHolds, undefined);
  assert.equal(context.caseDecisionWriteHolds, undefined);
  assert.deepEqual(
    context.cases.find((c) => c.definition.id === passed.definition.id),
    passed,
  );
  const wire = JSON.parse(JSON.stringify(context));
  for (const purpose of ['plan', 'summarize']) {
    const model = sessionModelContext(
      { ...wire, cases: Array(150).fill(wire.cases[0]) },
      purpose,
    );
    assert.equal(
      model.sessionState.coverageGaps,
      undefined,
      'reaches full compaction',
    );
    assert.equal(model.sessionState.retests[0].outcome, 'inconclusive');
    assert.equal(model.sessionState.retests[0].verdictId, undefined);
    assert.equal(model.cases[0].outcome, 'inconclusive');
    assert.equal(model.cases[0].report, null);
  }
  await finish(restarted, undefined, Number.MAX_SAFE_INTEGER);
  await restarted.agent.finishRun(f.client, f.run, 'normal');
  assert.equal(f.state.session.writeWait, undefined);
  assert.equal(f.state.session.retests[0].outcome, 'inconclusive');
  assert.equal(publishedRetest(f).outcome, 'inconclusive');
  assert.doesNotMatch(f.state.session.summary, /全部用例通过|保存成功/);
  assert.deepEqual(f.currentCase(passed.definition), passed);
  assert.equal(f.state.attempts.length, 1);
});

for (const [observer, terminal, cleared] of [
  ['planner commit', 'normal', false],
  ['planner commit', 'budget_limit', false],
  ['tick with an active planner', 'normal', false],
  ['tick with an active planner', 'normal', true],
])
  test(`an overdue tracked retest is ${cleared ? 'not frozen after clearing' : 'frozen'} by ${observer} before ${terminal}`, async (t) => {
    const start = Date.parse('2026-10-02T04:00:00.000Z');
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const f = fixture();
    f.run.effectiveConfig.actionPolicy = 'non_submitting';
    f.run.effectiveConfig.writeScope = [];
    const source = f.priorFinding();
    const siblingSource = f.priorFinding({}, source.runId);
    const legacySource = f.priorFinding({}, source.runId);
    const linked = f.addCase('passed', { retestOf: source.id });
    const sibling = f.addCase('passed', { retestOf: siblingSource.id });
    const legacy = f.addCase('passed', { retestOf: legacySource.id });
    const caseId = linked.definition.id;
    const legacyId = legacy.definition.id;
    const attempts = structuredClone(f.state.attempts);
    const storedRetest = (record) =>
      f.state.session.retests.find((r) => r.caseId === record.definition.id);
    await recordCaseResult(f, legacy);
    f.state.session.retests = [
      retestRow(source, linked),
      retestRow(siblingSource, sibling),
      retestRow(legacySource, legacy, 'fixed'),
    ];
    await f.agent.write(f.client, f.run, f.state.session);
    const legacyPublication = f.state.events.at(-1).payload.retests[2];
    assert.equal(legacyPublication.verdictId, undefined);
    f.state.session.reviewedTaskIds = attempts.map(({ jobId }) => jobId);
    f.manager.status = 'succeeded';
    f.ledger.peers.set(source.id, { pending: action() });
    f.ledger.findings.set(legacySource.id, { pending: action() });
    await advance(f);
    assert.deepEqual(f.state.session.writeWait.reportCaseIds, [
      caseId,
      legacyId,
    ]);
    assert.equal(
      Date.parse(f.state.session.writeWait.deadlineAt),
      start + 15_000,
    );
    assert.deepEqual(stages(f), []);

    t.mock.timers.tick(14_990);
    f.ledger.latestMessage = randomUUID();
    await advance(f);
    const review = f.state.enqueued[0];
    assert.deepEqual(stages(f), ['plan']);
    assert.equal(f.state.session.messageCursor, f.ledger.latestMessage);
    assert.equal(storedRetest(linked).outcome, 'pending');
    review.status = 'running';

    // A new pending peer for an unrelated case is not part of this expiry.
    f.ledger.peers.set(siblingSource.id, { pending: action() });
    t.mock.timers.tick(5);
    if (cleared) f.ledger.peers.delete(source.id);
    t.mock.timers.tick(15);
    const applyReview = () =>
      f.agent.applyPlan(
        f.client,
        f.run,
        review,
        proposal({ action: 'finish' }),
      );
    const plannerCommit = observer === 'planner commit';
    if (plannerCommit) await applyReview();
    else {
      f.reads.length = 0;
      await advance(f);
      assert.deepEqual(
        f.reads.filter(({ scope, peers }) => scope === 'cases' && peers),
        [{ scope: 'cases', ids: [caseId], peers: true }],
      );
      assert.equal(review.status, 'running');
    }
    assert.deepEqual(stages(f), ['plan']);
    assert.deepEqual(f.state.session.writeWait.reportCaseIds, []);
    assert.equal(
      storedRetest(linked).outcome,
      cleared ? 'pending' : 'inconclusive',
    );
    assert.equal(
      publishedRetest(f).outcome,
      cleared ? 'pending' : 'inconclusive',
    );
    assert.equal(
      storedRetest(linked).verdictId,
      cleared ? undefined : linked.verdict.id,
    );
    assert.equal(storedRetest(sibling).outcome, 'pending');
    assert.equal(storedRetest(legacy).outcome, 'fixed');
    assert.equal(storedRetest(legacy).verdictId, legacy.verdict.id);
    assert.equal(
      f.state.session.coverageGaps.some(
        (gap) => gap.includes('等待时限') && gap.includes(source.id),
      ),
      !cleared,
    );

    t.mock.timers.tick(250);
    f.ledger.peers.clear();
    f.ledger.findings.clear();
    if (!plannerCommit) await applyReview();
    review.status = 'succeeded';
    if (terminal === 'normal') {
      await advance(f);
      assert.deepEqual(stages(f), ['plan', 'finalize']);
      await finish(f);
    }
    await f.agent.finishRun(f.client, f.run, terminal);
    assert.equal(f.state.session.writeWait, undefined);
    assert.equal(
      storedRetest(linked).outcome,
      cleared ? 'fixed' : 'inconclusive',
    );
    assert.equal(storedRetest(sibling).outcome, 'fixed');
    assert.equal(storedRetest(legacy).outcome, 'fixed');
    assert.equal(legacyPublication.outcome, 'fixed');
    assert.deepEqual(f.state.attempts, attempts);
    for (const record of [linked, sibling, legacy])
      assert.deepEqual(f.currentCase(record.definition), record);
  });

for (const legacy of [true, false])
  test(`a ${legacy ? 'legacy' : 'verdict-bound'} fix ignores later peers only for the same published verdict`, async () => {
    const f = fixture();
    const source = f.priorFinding();
    const passed = f.addCase('passed', { retestOf: source.id });
    await recordCaseResult(f, passed);
    f.state.session.retests = [
      {
        ...retestRow(source, passed, 'fixed'),
        ...(legacy ? {} : { verdictId: passed.verdict.id }),
      },
    ];
    await f.agent.write(f.client, f.run, f.state.session);
    const earlierPublication = publishedRetest(f);
    f.ledger.peers.set(source.id, { pending: action() });
    const view = sessionModelContext(await f.agent.context(f.client, f.run));
    assert.equal(view.sessionState.retests[0].outcome, 'fixed');
    assert.equal(view.cases[0].outcome, 'passed');

    // Another execution has the same outcome string, but a different verdict.
    // A later peer must be checked before publishing this latest result.
    const retry = f.addJob(passed.definition.id, { attempt: 2 });
    f.addAttempt(passed.definition, { job: retry, outcome: 'passed' });
    const latest = f.currentCase(passed.definition);
    await recordCaseResult(f, latest);
    if (legacy)
      // v4 could emit an unchanged SessionReport when scheduling its review.
      // That is not proof the new verdict published the same conclusion.
      await appendEvent(
        f.client,
        f.run.projectId,
        f.run.id,
        'session.updated',
        f.state.session,
      );
    const result = sessionModelContext(await f.agent.context(f.client, f.run));
    assert.equal(result.sessionState.retests[0].outcome, 'pending');
    await f.apply(proposal({ action: 'finish' }));
    assert.equal(publishedRetest(f).outcome, 'pending');
    assert.equal(
      await finish(f, undefined, Number.MAX_SAFE_INTEGER),
      'write_pending',
    );
    await finish(f, undefined, -1);
    assert.equal(publishedRetest(f).outcome, 'inconclusive');
    assert.equal(publishedRetest(f).verdictId, latest.verdict.id);
    assert.equal(earlierPublication.outcome, 'fixed');
    assert.deepEqual(f.state.attempts[0].verdict, passed.verdict);
    assert.deepEqual(f.state.attempts[1].verdict, latest.verdict);
  });

test('a new retest with a core timeout does not wait twice, inherit an old recurrence, or produce one from a stale finding', async () => {
  const f = fixture();
  const source = f.priorFinding();
  const earlier = f.addCase('issue_found', { retestOf: source.id });
  const found = f.addFinding(earlier, { status: 'unconfirmed' });
  f.state.session.retests = [
    {
      findingId: source.id,
      title: source.title,
      caseId: earlier.definition.id,
      outcome: 'recurred',
      recurrenceFindingId: found.id,
    },
  ];
  const job = f.addJob(earlier.definition.id, {
    attempt: 2,
    result: { failure: { code: 'ACTION_WRITE_PENDING' } },
  });
  f.addAttempt(earlier.definition, {
    job,
    outcome: 'inconclusive',
  }).verdict.reasonCode = 'ACTION_WRITE_PENDING';
  f.ledger.findings.set(source.id, { pending: action() });
  await f.apply(
    proposal({
      action: 'finish',
      duplicateFindings: [
        { findingId: found.id, sameAs: source.id, reason: '再次发生' },
      ],
    }),
  );
  f.manager.status = 'succeeded';
  f.state.session.reviewedTaskIds = [...f.state.jobs.values()]
    .filter((item) => item.role === 'executor')
    .map((item) => item.id);
  assert.equal(f.state.findings.get(found.id).document.recurrenceOf, undefined);
  assert.equal(f.state.session.retests[0].outcome, 'inconclusive');
  assert.equal(f.state.session.retests[0].recurrenceFindingId, null);
  await advance(f);
  assert.equal(f.state.session.writeWait, undefined);
  assert.deepEqual(stages(f), ['finalize']);
  f.ledger.findings.clear();
  await finish(f);
  assert.equal(f.state.session.retests[0].outcome, 'inconclusive');
  assert.doesNotMatch(f.state.session.summary, /全部用例通过|保存成功/);
});

test('unknown arriving after a finalizer is queued masks a held recurrence but leaves evidence and the sibling pass', async () => {
  const f = fixture();
  const source = f.priorFinding();
  const record = f.addCase('issue_found', { retestOf: source.id });
  const sibling = f.addCase('passed');
  const found = f.addFinding(record, {
    recurrenceOf: source.id,
    status: 'confirmed',
    reproductionRef: randomUUID(),
  });
  f.state.session.retests = [
    {
      findingId: source.id,
      title: source.title,
      caseId: record.definition.id,
      outcome: 'recurred',
      recurrenceFindingId: found.id,
    },
  ];
  f.state.session.reviewedTaskIds = f.state.attempts
    .filter((a) =>
      [record.definition.id, sibling.definition.id].includes(a.caseId),
    )
    .map((a) => a.jobId);
  f.manager.status = 'succeeded';
  await advance(f);
  assert.deepEqual(stages(f), ['finalize']);
  const unknown = action();
  f.ledger.findings.set(source.id, { unknown });
  await finish(f);
  assert.equal(f.state.session.retests[0].outcome, 'inconclusive');
  assert.equal(f.state.session.retests[0].recurrenceFindingId, null);
  assert.doesNotMatch(f.state.session.summary, /全部用例通过|保存成功/);
  assert.ok(
    f.state.session.coverageGaps.some((gap) => gap.includes(unknown.taskId)),
  );
  assert.equal(f.state.findings.get(found.id).document.recurrenceOf, source.id);
  assert.deepEqual(f.currentCase(record.definition).verdict, record.verdict);
  const current = sessionModelContext(
    await f.agent.context(f.client, f.run),
    'summarize',
  );
  assert.equal(
    current.cases.find(({ caseId }) => caseId === sibling.definition.id)
      .outcome,
    'passed',
  );
});

test('retries wait only on exact peer/own decisions; an unlinked technical case is unaffected by requested-source fallback', async () => {
  const f = fixture();
  const source = f.priorFinding();
  f.run.effectiveConfig.taskIntent = 'reproduce';
  f.run.effectiveConfig.retestFindingIds = [source.id];
  const linked = f.addCase('inconclusive', { retestOf: source.id });
  const smoke = f.addCase('blocked');
  f.ledger.peers.set(source.id, { pending: action() });
  const ctx = await f.agent.context(f.client, f.run);
  const planner = sessionModelContext(ctx);
  assert.equal(ctx.caseWriteHolds, undefined);
  const linkedProjection = planner.cases.find(
    ({ caseId }) => caseId === linked.definition.id,
  );
  assert.ok(linkedProjection.retryWriteReconciliation.pending);
  assert.equal(linkedProjection.writeReconciliation, undefined);
  assert.equal(linkedProjection.retestSourceWriteReconciliation, undefined);
  const result = await retrySessionCases(
    f.client,
    f.coordinator,
    f.run,
    ctx.cases,
    [linked.definition.id, smoke.definition.id],
  );
  assert.deepEqual(result.pendingCaseIds, [linked.definition.id]);
  assert.deepEqual(result.caseIds, [smoke.definition.id]);
});

test('the reproduction collector waits on the exact held Finding without fabricating retest history', async (t) => {
  const tick = clock(t);
  const f = fixture();
  const issue = f.addCase('issue_found');
  const found = f.addFinding(issue);
  f.state.session.reviewedTaskIds = [f.state.attempts[0].jobId];
  f.manager.status = 'succeeded';
  f.ledger.cases.set(issue.definition.id, { pending: action() });
  await advance(f);
  assert.deepEqual(stages(f), []);
  assert.deepEqual(f.state.session.writeWait.reproductionFindingIds, [
    found.id,
  ]);
  assert.equal(f.state.session.retests, undefined);
  await advance(f);
  assert.deepEqual(stages(f), []);
  tick(WRITE_HOLD_WAIT_MS);
  await advance(f);
  assert.deepEqual(stages(f), ['finalize']);
  assert.equal(f.state.session.retests, undefined);
  assert.ok(
    f.state.session.coverageGaps.some(
      (gap) => gap.includes(found.id) && gap.includes('复现'),
    ),
  );
});

test('direct terminal finish rechecks a newer timed-out attempt even after the source has settled', async () => {
  const f = fixture();
  const source = f.priorFinding();
  const prior = f.addCase('passed', { retestOf: source.id });
  f.state.session.retests = [
    {
      findingId: source.id,
      title: source.title,
      caseId: prior.definition.id,
      outcome: 'fixed',
    },
  ];
  f.state.session.summary = '当前保存成功';
  const newJob = f.addJob(prior.definition.id, { attempt: 2 });
  f.addAttempt(prior.definition, {
    job: newJob,
    outcome: 'inconclusive',
  }).verdict.reasonCode = 'ACTION_WRITE_PENDING';
  await f.agent.finishRun(f.client, f.run, 'budget_limit');
  assert.equal(f.state.session.retests[0].outcome, 'inconclusive');
  assert.doesNotMatch(f.state.session.summary, /保存成功/);
  assert.deepEqual(
    f.state.attempts.find((attempt) => attempt.id === prior.verdict.attemptId)
      .verdict,
    prior.verdict,
  );
});

test('read-only decisions defer an explicit held retest without imposing the omitted-link admission guard', async () => {
  const f = fixture();
  f.run.effectiveConfig.actionPolicy = 'non_submitting';
  f.run.effectiveConfig.writeScope = [];
  f.run.effectiveConfig.taskIntent = 'reproduce';
  const source = f.priorFinding();
  f.run.effectiveConfig.retestFindingIds = [source.id];
  const pending = action();
  f.ledger.findings.set(source.id, { pending });
  await f.apply(
    proposal({
      cases: [retest(source), candidate('只读技术检查', entry, '查看报表')],
    }),
  );
  assert.deepEqual(
    inserts(f).map(({ params }) => params[3].title),
    ['只读技术检查'],
  );
  assert.deepEqual(stages(f), ['execute']);
  assert.deepEqual(f.state.session.writeWait.findingIds, [source.id]);
  assert.ok(f.reads.every(({ scope }) => scope === 'findings'));
  assertNoPendingGap(f, pending);
});

test('a completed read-only linked case still waits and projects later source holds while an unlinked sibling is clear', async (t) => {
  clock(t);
  const f = fixture();
  f.run.effectiveConfig.actionPolicy = 'non_submitting';
  f.run.effectiveConfig.writeScope = [];
  const source = f.priorFinding();
  const linked = f.addCase('passed', { retestOf: source.id });
  const smoke = f.addCase('passed');
  const pending = action();
  f.ledger.findings.set(source.id, { pending });
  f.state.session.reviewedTaskIds = f.state.attempts.map(
    (attempt) => attempt.jobId,
  );
  f.state.session.retests = [
    {
      findingId: source.id,
      title: source.title,
      caseId: linked.definition.id,
      outcome: 'fixed',
    },
  ];
  f.manager.status = 'succeeded';
  const context = await f.agent.context(f.client, f.run);
  const projected = sessionModelContext(context, 'summarize');
  assert.deepEqual(context.caseWriteHolds, {
    [linked.definition.id]: { pending },
  });
  assert.equal(
    projected.cases.find(({ caseId }) => caseId === smoke.definition.id)
      .outcome,
    'passed',
  );
  assert.equal(projected.sessionState.retests[0].outcome, 'inconclusive');
  await advance(f);
  assert.deepEqual(f.state.session.writeWait.reportCaseIds, [
    linked.definition.id,
  ]);
  assert.deepEqual(stages(f), []);
  const unknown = action();
  f.ledger.findings.set(source.id, { unknown });
  await advance(f);
  assert.deepEqual(stages(f), ['finalize']);
  await finish(f);
  assert.equal(f.state.session.retests[0].outcome, 'inconclusive');
  assert.ok(
    f.state.session.coverageGaps.some((gap) => gap.includes(unknown.taskId)),
  );
  assert.deepEqual(f.currentCase(linked.definition).verdict, linked.verdict);
});

test('a read-only explicit retry checks its linked peer but does not scan an unlinked case', async () => {
  const f = fixture();
  f.run.effectiveConfig.actionPolicy = 'non_submitting';
  f.run.effectiveConfig.writeScope = [];
  const source = f.priorFinding();
  const linked = f.addCase('blocked', { retestOf: source.id });
  const ordinary = f.addCase('blocked');
  f.ledger.peers.set(source.id, { unknown: action() });
  const context = await f.agent.context(f.client, f.run);
  f.reads.length = 0;
  const result = await retrySessionCases(
    f.client,
    f.coordinator,
    f.run,
    context.cases,
    [linked.definition.id, ordinary.definition.id],
  );
  assert.deepEqual(result.caseIds, [ordinary.definition.id]);
  assert.ok(
    result.notes.some((note) => note.includes(WRITE_RECONCILIATION_NOTE)),
  );
  assert.deepEqual(f.reads, [
    { scope: 'cases', ids: [linked.definition.id], peers: true },
  ]);
});
