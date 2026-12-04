// A problem found again in a later run is linked to the earlier finding, never
// merged into it: the earlier run's record and evidence stay as they were.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import { mergeSessionFindings } from '../dist/session-findings.js';
import { sessionModelContext } from '../dist/session-schemas.js';
import { parseSessionDecision } from '../dist/session-planning.js';
import { candidate, proposal, sessionFixture } from './fixtures/session.mjs';

const projectId = randomUUID();
const currentRun = randomUUID();
const earlierRun = randomUUID();

const finding = (runId, patch = {}) =>
  parseContract('Finding', {
    id: randomUUID(),
    runId,
    caseIds: [randomUUID()],
    kind: 'functional',
    status: 'confirmed',
    title: '错误密码登录没有提示',
    severity: 'medium',
    expected: '提示账号或密码错误',
    actual: '页面没有任何提示',
    expectedSource: 'inferred',
    reproSteps: ['输入错误密码', '点击登录'],
    evidenceRefs: [randomUUID()],
    reproductionRef: randomUUID(),
    triageDisposition: 'open',
    version: 1,
    ...patch,
  });

/** Just the queries mergeSessionFindings issues, over an in-memory table. */
function store(current, earlier) {
  const rows = new Map([...current, ...earlier].map((f) => [f.id, f]));
  const updates = [];
  const client = {
    async query(sql, params = []) {
      if (sql.includes('FOR UPDATE') && sql.includes('FROM findings'))
        return {
          rows: [...rows.values()]
            .filter((f) => f.runId === params[1])
            .map((f) => ({ id: f.id, document: f })),
        };
      if (sql.includes('AND id=$2 AND run_id<>$3')) {
        const f = rows.get(params[1]);
        return { rows: f && f.runId !== params[2] ? [{ document: f }] : [] };
      }
      if (sql.includes('UPDATE findings')) {
        rows.set(params[3], params[2]);
        updates.push(params[2]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('SELECT event_seq FROM runs'))
        return { rows: [{ event_seq: '0' }] };
      return { rows: [], rowCount: 0 };
    },
  };
  return { client, rows, updates, run: { id: currentRun, projectId } };
}
const entry = (source, target) => ({
  findingId: source.id,
  sameAs: target.id,
  reason: '同一页面、同样没有错误提示',
});

test('a problem seen again links to the earlier one and leaves it untouched', async () => {
  for (const disposition of ['open', 'accepted', 'works_as_intended']) {
    const earlier = finding(earlierRun, { triageDisposition: disposition });
    const source = finding(currentRun);
    const db = store([source], [earlier]);
    const notes = await mergeSessionFindings(db.client, db.run, [
      entry(source, earlier),
    ]);
    const linked = db.rows.get(source.id);
    assert.equal(linked.knownFindingId, earlier.id);
    assert.equal(linked.recurrenceOf, undefined);
    // Still its own, countable finding of this run.
    assert.equal(linked.triageDisposition, 'open');
    assert.equal(linked.duplicateOf, undefined);
    assert.equal(linked.version, 2);
    assert.deepEqual(db.rows.get(earlier.id), earlier);
    assert.deepEqual(
      db.updates.map((f) => f.id),
      [source.id],
    );
    assert.match(notes[0], /已知问题/);
  }
});

test('the return of a closed or unreproducible problem is reviewed again', async () => {
  for (const disposition of ['closed', 'cannot_reproduce']) {
    const earlier = finding(earlierRun, { triageDisposition: disposition });
    const source = finding(currentRun);
    const db = store([source], [earlier]);
    const notes = await mergeSessionFindings(db.client, db.run, [
      entry(source, earlier),
    ]);
    assert.equal(db.rows.get(source.id).recurrenceOf, earlier.id);
    assert.equal(db.rows.get(source.id).knownFindingId, undefined);
    assert.match(notes[0], /再次出现/);
  }
});

test('a link to a later sighting resolves to the original problem', async () => {
  const original = finding(earlierRun);
  const sighting = finding(randomUUID(), { knownFindingId: original.id });
  const merged = finding(earlierRun, {
    triageDisposition: 'duplicate',
    duplicateOf: original.id,
  });
  for (const target of [sighting, merged]) {
    const source = finding(currentRun);
    const db = store([source], [original, sighting, merged]);
    await mergeSessionFindings(db.client, db.run, [entry(source, target)]);
    assert.equal(db.rows.get(source.id).knownFindingId, original.id);
  }
});

test('unknown targets and already linked findings are ignored with a note', async () => {
  const earlier = finding(earlierRun);
  const linked = finding(currentRun, { knownFindingId: earlier.id });
  const source = finding(currentRun);
  const db = store([linked, source], [earlier]);
  const notes = await mergeSessionFindings(db.client, db.run, [
    entry(linked, earlier),
    { ...entry(source, earlier), sameAs: randomUUID() },
  ]);
  assert.match(notes[0], /已关联到之前的问题/);
  assert.match(notes[1], /之前的运行中没有这个缺陷/);
  assert.deepEqual(db.updates, []);
});

test('the planner sees earlier problems only while something can be linked', async () => {
  const earlier = finding(earlierRun, { triageDisposition: 'accepted' });
  const fresh = finding(currentRun);
  const base = {
    session: {
      objective: '冒烟测试登录',
      round: 2,
      status: 'reviewing',
      plan: '',
      caseIds: [],
      exploredUrls: [],
      coverageGaps: [],
      summary: '',
      history: [],
    },
    targetUrl: 'https://fixture.test/',
    sources: [],
    observations: [],
    cases: [],
    activeTasks: [],
    remainingCases: 4,
    remainingPages: 1,
    concurrency: 2,
    actionPolicy: 'non_submitting',
    taskIntent: 'flow',
    writeScope: [],
    assertionCapabilities: {
      structuredOutput: true,
      nativeTools: false,
      imageInput: false,
    },
  };
  const plan = sessionModelContext(
    { ...base, findings: [fresh], knownFindings: [earlier] },
    'plan',
  );
  assert.deepEqual(
    plan.knownFindings.map((f) => [f.id, f.triageDisposition]),
    [[earlier.id, 'accepted']],
  );
  assert.equal(
    'knownFindings' in
      sessionModelContext(
        { ...base, findings: [fresh], knownFindings: [earlier] },
        'summarize',
      ),
    false,
  );
  const summary = sessionModelContext(
    {
      ...base,
      findings: [{ ...fresh, knownFindingId: earlier.id }],
    },
    'summarize',
  );
  assert.equal(summary.findings[0].knownFindingId, earlier.id);

  // The session context loads them from earlier runs of the project only
  // while this run has a finding that is not merged or linked yet.
  const fixture = sessionFixture();
  const record = fixture.addCase('issue_found');
  fixture.addFinding(record, { runId: randomUUID(), title: '之前的问题' });
  const loads = () =>
    fixture.state.queries.filter((q) =>
      q.sql.includes('JOIN runs r ON r.project_id=f.project_id'),
    ).length;
  const quiet = await fixture.agent.context(fixture.client, fixture.run);
  assert.equal(quiet.knownFindings, undefined);
  assert.equal(loads(), 0);
  fixture.addFinding(record);
  const busy = await fixture.agent.context(fixture.client, fixture.run);
  assert.deepEqual(
    busy.knownFindings.map((f) => f.title),
    ['之前的问题'],
  );
  assert.equal(loads(), 1);
});

test('assumptions are kept leniently and accumulate on the session report', async () => {
  const { decision, notes } = parseSessionDecision(
    proposal({
      assumptions: ['未说明分页大小，按每页 10 条验证', 7, 'x'.repeat(400)],
    }),
  );
  assert.deepEqual(decision.assumptions, [
    '未说明分页大小，按每页 10 条验证',
    'x'.repeat(300),
  ]);
  assert.deepEqual(notes, []);
  assert.deepEqual(
    parseSessionDecision(proposal({ assumptions: '不是数组' })).notes,
    ['assumptions 格式无效，已忽略。'],
  );

  const fixture = sessionFixture();
  await fixture.agent.applyPlan(
    fixture.client,
    fixture.run,
    fixture.manager,
    proposal({
      cases: [candidate()],
      assumptions: ['错误密码按 WrongPwd_123 输入'],
    }),
  );
  assert.deepEqual(fixture.state.session.assumptions, [
    '错误密码按 WrongPwd_123 输入',
  ]);
  // A round without assumptions keeps the earlier ones.
  fixture.state.session.round = 2;
  fixture.manager.result.sessionRound = 2;
  await fixture.agent.applyPlan(
    fixture.client,
    fixture.run,
    fixture.manager,
    proposal({ action: 'finish' }),
  );
  assert.deepEqual(fixture.state.session.assumptions, [
    '错误密码按 WrongPwd_123 输入',
  ]);
});
