// Re-checking problems an earlier run reported and that are marked fixed since.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { closeRetests, refreshRetests } from '../dist/session-retests.js';
import { reviewSessionProposal } from '../dist/session-planning.js';
import { sessionModelContext } from '../dist/session-schemas.js';
import { mergeSessionFindings } from '../dist/session-findings.js';
import { candidate, proposal, sessionFixture } from './fixtures/session.mjs';

/** A fixture with one earlier run's problem; patch marks how it was fixed. */
function withEarlier(patch = { triageDisposition: 'closed' }) {
  const f = sessionFixture();
  const earlierCase = f.addCase('issue_found');
  const earlier = f.addFinding(earlierCase, {
    runId: randomUUID(),
    title: '保存后列表没有刷新',
    ...patch,
  });
  return { f, earlier, earlierCase };
}
const record = (id, outcome) => ({
  definition: { id },
  outcome,
  verdict: ['passed', 'issue_found'].includes(outcome)
    ? { id: randomUUID(), status: outcome }
    : null,
});
const found = (caseId, patch = {}) => ({
  id: randomUUID(),
  caseIds: [caseId],
  triageDisposition: 'open',
  ...patch,
});

test('a retest outcome follows its case: passed is fixed, an issue is a recurrence', () => {
  const [a, b, c, d] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const retest = (caseId) => ({
    findingId: randomUUID(),
    title: 't',
    caseId,
    outcome: 'pending',
    recurrenceFindingId: null,
  });
  const issue = found(b);
  const out = refreshRetests(
    [retest(a), retest(b), retest(c), retest(d)],
    [
      record(a, 'passed'),
      record(b, 'issue_found'),
      record(c, 'blocked'),
      record(d, 'not_run'),
    ],
    [issue],
  );
  assert.deepEqual(
    out.map((r) => r.outcome),
    ['fixed', 'recurred', 'inconclusive', 'pending'],
  );
  assert.equal(out[1].recurrenceFindingId, issue.id);
});

test('an inconclusive retest bound to a withheld pass can change only with a new case verdict', () => {
  const caseId = randomUUID();
  const prior = record(caseId, 'passed');
  const newer = record(caseId, 'passed');
  const withheld = {
    findingId: randomUUID(),
    title: '已复测',
    caseId,
    outcome: 'inconclusive',
    verdictId: prior.verdict.id,
    recurrenceFindingId: null,
  };
  assert.deepEqual(refreshRetests([withheld], [prior], []), [withheld]);
  assert.deepEqual(refreshRetests([withheld], [newer], []), [
    { ...withheld, outcome: 'fixed', verdictId: newer.verdict.id },
  ]);
});

test('closing lists every offered problem: re-checked, without a result, or not retested', () => {
  const caseId = randomUUID();
  const checked = { id: randomUUID(), title: '已复测' };
  const skipped = { id: randomUUID(), title: '没复测' };
  const { retests, gaps } = closeRetests(
    {
      retests: [
        {
          findingId: checked.id,
          title: checked.title,
          caseId,
          outcome: 'pending',
          recurrenceFindingId: null,
        },
      ],
    },
    [{ finding: skipped, entryUrl: null, requiresLogin: true }],
    [record(caseId, 'inconclusive')],
    [],
  );
  assert.deepEqual(
    retests.map((r) => [r.title, r.outcome]),
    [
      ['已复测', 'inconclusive'],
      ['没复测', 'not_run'],
    ],
  );
  assert.ok(gaps.some((g) => g.includes('没有复测：没复测')));
  assert.ok(gaps.some((g) => g.includes('没有结论：已复测')));
});

test('the planner is offered problems closed in review or resolved in ZenTao, once', async () => {
  const { f, earlier, earlierCase } = withEarlier();
  const zentao = f.addFinding(earlierCase, {
    runId: randomUUID(),
    title: '禅道已解决的问题',
    triageDisposition: 'accepted',
    externalIssue: {
      system: 'zentao',
      id: '42',
      url: 'http://zentao.test/zentao/bug-view-42.html',
      status: 'resolved',
      resolution: 'fixed',
      submittedAt: new Date().toISOString(),
      syncedAt: null,
    },
  });
  f.addFinding(earlierCase, {
    runId: randomUUID(),
    title: '还没修',
    triageDisposition: 'accepted',
  });
  f.addFinding(earlierCase, {
    runId: randomUUID(),
    title: '禅道关闭为设计如此',
    triageDisposition: 'accepted',
    externalIssue: {
      system: 'zentao',
      id: '43',
      url: 'http://zentao.test/zentao/bug-view-43.html',
      status: 'closed',
      resolution: 'bydesign',
      submittedAt: new Date().toISOString(),
      syncedAt: null,
    },
  });
  const context = await f.agent.context(f.client, f.run);
  assert.deepEqual(context.retestFindings.map((t) => t.finding.title).sort(), [
    '保存后列表没有刷新',
    '禅道已解决的问题',
  ]);
  const target = context.retestFindings.find(
    (t) => t.finding.id === earlier.id,
  );
  assert.equal(target.entryUrl, 'https://fixture.test/orders');
  assert.equal(target.requiresLogin, true);

  const plan = sessionModelContext(context, 'plan');
  assert.deepEqual(
    plan.retestFindings.map((t) => [t.id, t.fixedBy]).sort(),
    [
      [earlier.id, 'review'],
      [zentao.id, 'zentao'],
    ].sort(),
  );
  assert.equal(
    'retestFindings' in sessionModelContext(context, 'summarize'),
    false,
  );

  // Claimed by this session, or verified by another: no longer offered.
  f.state.session = {
    ...f.state.session,
    retests: [
      {
        findingId: earlier.id,
        title: 'x',
        caseId: randomUUID(),
        outcome: 'pending',
        recurrenceFindingId: null,
      },
    ],
  };
  f.state.otherRetests = [{ findingId: zentao.id, outcome: 'fixed' }];
  assert.equal(
    (await f.agent.context(f.client, f.run)).retestFindings,
    undefined,
  );
});

test('an offered retest keeps its link; known duplicates are skipped, not dispatched unlinked', () => {
  const offered = { id: randomUUID(), title: '已修复' };
  const claimed = { id: randomUUID(), title: '已在复测' };
  const base = {
    targetUrl: 'https://fixture.test/',
    allowedOrigins: ['https://fixture.test'],
    protectedOrigins: [],
    remainingCases: 10,
    remainingPages: 10,
    sources: [],
    existingCases: [],
    exploredUrls: [],
    retestFindings: [offered, claimed].map((finding) => ({
      finding,
      entryUrl: null,
      requiresLogin: true,
    })),
    claimedRetests: [claimed.id],
  };
  const accepted = reviewSessionProposal(
    proposal({
      cases: [
        {
          ...candidate('复测一', 'https://fixture.test/a'),
          retestOf: offered.id,
        },
        {
          ...candidate('复测二', 'https://fixture.test/b'),
          retestOf: offered.id,
        },
        {
          ...candidate('复测三', 'https://fixture.test/c'),
          retestOf: claimed.id,
        },
        {
          ...candidate('复测四', 'https://fixture.test/d'),
          retestOf: randomUUID(),
        },
      ],
    }),
    base,
  );
  assert.deepEqual(
    accepted.cases.map((c) => c.retestOf),
    [offered.id],
  );
  assert.equal(
    accepted.coverageGaps.filter((g) => g.startsWith('重复复测已跳过')).length,
    2,
  );
  assert.equal(
    accepted.coverageGaps.filter((g) => /用例未派发.*不在待复测列表/.test(g))
      .length,
    1,
  );
});

test('a retest case is recorded, and a problem it reports comes back as a recurrence', async () => {
  const { f, earlier } = withEarlier();
  await f.agent.applyPlan(
    f.client,
    f.run,
    f.manager,
    proposal({
      cases: [
        {
          ...candidate(
            '复测：保存后刷新',
            'https://fixture.test/orders',
            '新建并保存',
          ),
          retestOf: earlier.id,
        },
      ],
    }),
  );
  const [retest] = f.state.session.retests;
  assert.equal(retest.findingId, earlier.id);
  assert.equal(retest.outcome, 'pending');
  assert.equal(f.state.cases.get(retest.caseId).retestOf, earlier.id);

  // The retest fails and reports the problem again.
  const definition = f.state.cases.get(retest.caseId);
  f.addAttempt(definition, { outcome: 'issue_found' });
  const again = f.addFinding(f.currentCase(definition), {
    title: '保存后列表还是旧数据',
  });
  f.state.session = { ...f.state.session, round: 2 };
  f.manager.result.sessionRound = 2;
  await f.agent.applyPlan(
    f.client,
    f.run,
    f.manager,
    proposal({ action: 'finish' }),
  );
  assert.equal(
    f.state.findings.get(again.id).document.recurrenceOf,
    earlier.id,
  );
  assert.deepEqual(
    f.state.session.retests.map((r) => [r.outcome, r.recurrenceFindingId]),
    [['recurred', again.id]],
  );
  assert.ok(
    f.state.session.coverageGaps.some((g) => g.startsWith('缺陷再次出现')),
  );
});

test('seen again after it was resolved in ZenTao is a recurrence, not a known problem', async () => {
  const { f, earlier, earlierCase } = withEarlier({
    triageDisposition: 'accepted',
    externalIssue: {
      system: 'zentao',
      id: '7',
      url: 'http://zentao.test/zentao/bug-view-7.html',
      status: 'resolved',
      resolution: 'fixed',
      submittedAt: new Date().toISOString(),
      syncedAt: null,
    },
  });
  const source = f.addFinding(earlierCase);
  const notes = await mergeSessionFindings(f.client, f.run, [
    { findingId: source.id, sameAs: earlier.id, reason: '同一个问题' },
  ]);
  assert.equal(
    f.state.findings.get(source.id).document.recurrenceOf,
    earlier.id,
  );
  assert.match(notes[0], /禅道已解决/);
});

test('concluding marks offered problems that were never retested', async () => {
  const { f } = withEarlier();
  await f.agent.conclude(f.client, f.run, {
    overview: '完成',
    caseComments: [],
    coverageGaps: [],
  });
  assert.deepEqual(
    f.state.session.retests.map((r) => [r.title, r.outcome, r.caseId]),
    [['保存后列表没有刷新', 'not_run', null]],
  );
  assert.ok(
    f.state.session.coverageGaps.some((g) =>
      g.includes('已修复问题本次没有复测'),
    ),
  );
});

test('a retest session offers only the problems it was started for, in any state', async () => {
  const { f, earlierCase } = withEarlier();
  const named = f.addFinding(earlierCase, {
    runId: randomUUID(),
    title: '用户点名复测',
    triageDisposition: 'accepted',
  });
  f.run.effectiveConfig = {
    ...f.run.effectiveConfig,
    retestFindingIds: [named.id],
  };
  const context = await f.agent.context(f.client, f.run);
  assert.deepEqual(
    context.retestFindings.map((t) => [t.finding.title, t.requested]),
    [['用户点名复测', true]],
  );
  const plan = sessionModelContext(context, 'plan');
  assert.equal(plan.retestFindings[0].requested, true);
  assert.equal(plan.retestFindings[0].fixedBy, 'not_yet');

  // Its retest case is recorded; a pass reads as fixed.
  await f.agent.applyPlan(
    f.client,
    f.run,
    f.manager,
    proposal({
      cases: [
        {
          ...candidate(
            '复测：点名问题',
            'https://fixture.test/orders',
            '重走一遍',
          ),
          retestOf: named.id,
        },
      ],
    }),
  );
  const [retest] = f.state.session.retests;
  assert.equal(retest.findingId, named.id);
  f.addAttempt(f.state.cases.get(retest.caseId), { outcome: 'passed' });
  await f.agent.conclude(f.client, f.run, {
    overview: '完成',
    caseComments: [],
    coverageGaps: [],
  });
  assert.deepEqual(
    f.state.session.retests.map((r) => r.outcome),
    ['fixed'],
  );
});
