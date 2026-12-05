import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  LocalVolumeArtifactStore,
  ReportBuilder,
  renderMarkdownReport,
  unpackZip,
} from '@localqa/report';
import { Router } from '../dist/router.js';
import { registerExecutionRoutes } from '../dist/routes/execution.js';

const sample = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/report.sample.json', import.meta.url),
  ),
);
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const router = new Router();
registerExecutionRoutes(router);
const reportPath = `/api/v1/runs/${sample.run.id}/report`;

const hold = (record, extra = {}) => ({
  subject_id: record.definition.id,
  outcome: 'unknown',
  task_id: uid(100),
  step_id: uid(101),
  seq: 7,
  tool_name: 'click',
  kind: 'save',
  ...extra,
});
const writeWarnings = (report) =>
  report.warnings.filter((warning) => warning.includes('写操作结果未知'));

// Exercise both report entry points against the same persisted rows, not a
// PostgreSQL instance. In particular the hold query doesn't need a verdict.
function fixture({
  cases = sample.cases,
  holds = [],
  findings = sample.findings,
  session,
  actionPolicy = 'approved_workflows',
  taskIntent = 'flow',
  requestedIds,
  groups = new Map(),
  sourceHolds = [],
  queuedCaseIds = [],
}) {
  const run = {
    ...sample.run,
    status: 'failed',
    terminationReason: 'worker_failure',
    effectiveConfig: {
      ...sample.run.effectiveConfig,
      actionPolicy,
      taskIntent,
      ...(requestedIds ? { retestFindingIds: requestedIds } : {}),
    },
    stats: {
      cases: cases.length,
      passed: cases.filter((c) => c.outcome === 'passed').length,
      issues: 1,
      blocked: 1,
      findings: 1,
    },
  };
  const documents = (items) => ({
    rows: items.map((document) => ({ document })),
  });
  const holdReads = [];
  const sourceReads = [];
  const summaryReads = [];
  const exportSnapshots = [];
  const client = {
    async query(sql, values) {
      if (sql.includes('SELECT project_id FROM runs'))
        return { rows: [{ project_id: run.projectId }] };
      if (sql.includes('AS role FROM projects'))
        return { rows: [{ role: 'viewer' }] };
      if (sql.includes('AS dto FROM runs')) return { rows: [{ dto: run }] };
      if (sql.includes('SELECT a.subject_id,a.finding_id,m.member_id')) {
        return {
          rows: values[1].flatMap((id) => {
            const group = groups.get(id);
            return (
              group?.memberIds.map((member) => ({
                subject_id: id,
                finding_id: group.findingId,
                member_id: member,
              })) ?? []
            );
          }),
        };
      }
      if (sql.includes('a.business_write_kind')) {
        assert.doesNotMatch(sql, /final_valid_verdicts/);
        assert.doesNotMatch(
          sql,
          /lower\(c\.document->>'retestOf'\)=m\.member_id::text/,
          'report never reads cross-run admission peers',
        );
        assert.equal(values[0], run.projectId);
        if (values.length === 2) {
          sourceReads.push(values);
          return {
            rows: sourceHolds.filter((row) =>
              values[1].includes(row.subject_id),
            ),
          };
        }
        holdReads.push(values);
        const caseIds = values[2];
        assert.equal(values[1], run.id);
        assert.deepEqual(
          values[3],
          [],
          'no dedicated requested-Finding fallback in case reports',
        );
        assert.ok(
          caseIds.every((id) => cases.some((c) => c.definition.id === id)),
        );
        return {
          rows: holds.filter((row) => caseIds.includes(row.subject_id)),
        };
      }
      if (sql.includes('SELECT c.document AS definition'))
        return {
          rows: cases
            .filter((c) => values.length === 2 || c.definition.id === values[0])
            .map((c) => ({ ...c, project_id: run.projectId, run_id: run.id })),
        };
      if (sql.includes('FROM case_attempts a')) {
        const verdict = cases.find(
          (c) => c.definition.id === values[0],
        )?.verdict;
        return {
          rows: verdict
            ? [
                {
                  dto: {
                    id: verdict.attemptId,
                    caseId: verdict.caseId,
                    attemptNumber: 1,
                    taskId: uid(152),
                    status: 'completed',
                    verdict,
                    startedAt: null,
                    finishedAt: null,
                  },
                },
              ]
            : [],
        };
      }
      if (sql.includes('SELECT id, document FROM run_cases'))
        return {
          rows: cases.map((c) => ({
            id: c.definition.id,
            document: c.definition,
          })),
        };
      if (sql.includes('FROM case_attempts'))
        return {
          rows: cases
            .filter(
              (c) =>
                c.outcome !== 'not_run' ||
                queuedCaseIds.includes(c.definition.id),
            )
            .map((c) => ({
              case_id: c.definition.id,
              status:
                c.outcome === 'not_run'
                  ? 'queued'
                  : c.verdict
                    ? 'completed'
                    : 'interrupted',
            })),
        };
      if (sql.includes('FROM final_valid_verdicts'))
        return {
          rows: cases
            .filter((c) => c.verdict)
            .map((c) => ({
              case_id: c.definition.id,
              document: c.verdict,
            })),
        };
      if (sql.includes('FROM findings')) return documents(findings);
      if (sql.includes('FROM artifacts')) return documents(sample.artifacts);
      if (sql.includes('FROM run_sessions')) {
        assert.deepEqual(values, [run.projectId, run.id]);
        return documents(session ? [session] : []);
      }
      if (sql.startsWith('INSERT INTO exports')) {
        exportSnapshots.push(values[4]);
        return { rowCount: 1 };
      }
      if (sql.startsWith('INSERT INTO artifacts')) return { rowCount: 1 };
      if (
        sql.includes('FROM reproductions') ||
        sql.includes('FROM steps') ||
        sql.includes('FROM model_requests') ||
        sql.includes("role = 'finalizer'") ||
        sql.includes("role='finalizer'")
      )
        return { rows: [] };
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const ctx = {
    headers: { cookie: 'session=test-fixture-cookie' },
    api: {
      accountsRepo: { authenticate: async () => ({ id: run.creatorId }) },
      db: { actor: async (_actor, callback) => callback(client) },
      runRepo: {
        summary: async (...args) => {
          summaryReads.push(args);
          return sample.summary;
        },
      },
    },
  };
  async function get(pathname, query = {}) {
    const method = 'GET';
    const { handler, params } = router.match(method, pathname);
    const res = {};
    const response = await handler({
      ...ctx,
      method,
      pathname,
      params,
      res,
      query,
    });
    assert.equal(res.statusCode, 200);
    return response;
  }
  return {
    apiReport: () => get(reportPath),
    apiCases: (query) => get(`/api/v1/runs/${run.id}/cases`, query),
    apiCase: (id) => get(`/api/v1/cases/${id}`),
    apiAttempts: (id) => get(`/api/v1/cases/${id}/attempts`),
    exportReport: () =>
      new ReportBuilder().build(client, run.projectId, run.id),
    async exportViaApi(t, format) {
      const root = await mkdtemp(join(tmpdir(), 'localqa-retest-report-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const method = 'POST';
      const pathname = `/api/v1/runs/${run.id}/exports`;
      const route = router.match(method, pathname);
      const res = {};
      const exported = await route.handler({
        ...ctx,
        method,
        pathname,
        params: route.params,
        res,
        body: { format },
        api: { ...ctx.api, artifacts: { root } },
      });
      assert.equal(res.statusCode, 202);
      assert.equal(exported.format, format);
      assert.equal(exported.status, 'ready');
      return new LocalVolumeArtifactStore(root).get(
        run.projectId,
        run.id,
        exported.artifactId,
      );
    },
    holdReads,
    sourceReads,
    summaryReads,
    exportSnapshots,
    run,
  };
}

test('API and export warn for exact unknown writes after lease loss and never count held cases as passed', async () => {
  const cases = structuredClone(sample.cases);
  cases[0].definition.title =
    '保存订单\nhttps://secret.test/path?payload=hidden';
  cases[0].verdict.verified = ['保存成功（执行时的原始观察）'];
  const interrupted = cases[4];
  interrupted.outcome = 'inconclusive';
  const pending = structuredClone(cases[1]);
  pending.definition.id = uid(110);
  pending.verdict = {
    ...pending.verdict,
    id: uid(111),
    caseId: uid(110),
    attemptId: uid(112),
  };
  cases.push(pending);
  const stored = structuredClone(cases);
  const source = fixture({
    cases,
    holds: [
      hold(cases[0], { tool_call: { args: { text: 'sensitive payload' } } }),
      hold(interrupted, { seq: null, step_id: null, kind: 'send' }),
      hold(pending, { outcome: 'pending' }),
      hold(cases[3], { kind: 'create' }),
    ],
  });
  const exported = await source.exportReport();
  const apiReport = await source.apiReport();
  for (const report of [apiReport, exported]) {
    assert.deepEqual(
      report.cases.map((c) => c.outcome),
      [
        'inconclusive',
        'passed',
        'issue_found',
        'blocked',
        'inconclusive',
        'inconclusive',
      ],
    );
    assert.deepEqual(report.summary, {
      planned: 6,
      passed: 1,
      issueFound: 1,
      blocked: 1,
      inconclusive: 3,
      notRun: 0,
      attempted: 6,
      evaluated: 2,
      passRate: 0.5,
      attemptRate: 1,
    });
    assert.deepEqual(report.run.stats, { ...source.run.stats, passed: 1 });
    assert.equal(report.cases[4].verdict, null);
    for (const index of [0, 5]) {
      const verdict = report.cases[index].verdict;
      const prior = stored[index].verdict;
      assert.equal(verdict.id, prior.id);
      assert.equal(verdict.attemptId, prior.attemptId);
      assert.equal(verdict.status, 'inconclusive');
      assert.equal(
        verdict.reasonCode,
        index === 0 ? 'ACTION_OUTCOME_UNKNOWN' : 'ACTION_WRITE_PENDING',
      );
      assert.match(
        verdict.summary,
        index === 0 ? /^写操作结果未知，需人工核对/ : /^相关写操作尚在结算/,
      );
      assert.ok(
        verdict.summary.endsWith(`先前判定（历史记录）：${prior.summary}`),
      );
      assert.deepEqual(
        verdict.criterionResults.map(({ evidenceRefs }) => evidenceRefs),
        prior.criterionResults.map(({ evidenceRefs }) => evidenceRefs),
      );
      assert.ok(
        verdict.criterionResults.every(
          (criterion) =>
            criterion.result === 'unknown' &&
            criterion.reason.includes('先前验收（历史通过）'),
        ),
      );
      assert.deepEqual(verdict.verified, prior.verified ? [] : undefined);
    }
    assert.deepEqual(report.cases.slice(1, 4), stored.slice(1, 4));
    const warnings = writeWarnings(report);
    assert.equal(warnings.length, 3, 'pending alone is not an unknown warning');
    const saved = warnings.find((w) => w.includes(cases[0].definition.id));
    assert.match(saved, /保存订单.*第 7 步.*点击「保存」/);
    assert.ok(saved.includes(uid(101)));
    const lost = warnings.find((w) => w.includes(interrupted.definition.id));
    assert.ok(lost.includes(interrupted.definition.title));
    assert.match(lost, /点击「发送」/);
    assert.doesNotMatch(lost, /第 .*步|步骤 ID/);
    for (const warning of warnings) {
      assert.ok(warning.length <= 2000);
      assert.doesNotMatch(warning, /https?:\/\/|payload|hidden/);
    }
  }
  const markdown = renderMarkdownReport(exported);
  assert.match(markdown, /【无结论】保存订单/);
  assert.match(markdown, /\*\*未知\*\*（写操作结果未知/);
  assert.ok(markdown.includes(writeWarnings(exported)[0]));
  assert.deepEqual((await source.apiCases()).items, apiReport.cases);
  const page = await source.apiCases({ limit: '1' });
  assert.deepEqual(page.items, apiReport.cases.slice(0, 1));
  assert.equal(page.nextCursor, 'MQ');
  const heldId = cases[0].definition.id;
  assert.deepEqual(await source.apiCase(heldId), apiReport.cases[0]);
  assert.deepEqual(await source.apiCase(cases[1].definition.id), stored[1]);
  assert.deepEqual(
    (await source.apiAttempts(heldId)).items[0].verdict,
    stored[0].verdict,
  );
  await assert.rejects(source.apiCase(uid(900)), { code: 'NOT_FOUND' });
  assert.deepEqual(
    cases,
    stored,
    'stored attempt verdict and evidence remain intact',
  );
  assert.equal(source.holdReads.length, 6);
  assert.deepEqual(source.summaryReads, []);
});

test('live report and export count the same case set and skip unlinked cases in read-only runs', async () => {
  for (const actionPolicy of ['approved_workflows', 'non_submitting']) {
    const source = fixture({
      holds: [hold(sample.cases[3])],
      actionPolicy,
      queuedCaseIds: [sample.cases[4].definition.id],
    });
    const approved = actionPolicy === 'approved_workflows';
    for (const report of [
      await source.apiReport(),
      await source.exportReport(),
    ]) {
      assert.equal(writeWarnings(report).length, Number(approved));
      assert.deepEqual(report.cases, sample.cases);
      assert.deepEqual(report.summary, sample.summary); // exact 2/3, not rounded
    }
    assert.equal(source.holdReads.length, approved ? 2 : 0);
    assert.deepEqual(source.summaryReads, []);
  }
});

test('read-only retests still project exact linked source holds, without changing their unlinked technical sibling', async () => {
  const cases = structuredClone(sample.cases);
  const linked = cases[0];
  const sibling = cases[1];
  assert.equal(linked.outcome, 'passed');
  linked.definition.retestOf = uid(792);
  delete sibling.definition.retestOf;
  const source = fixture({
    cases,
    actionPolicy: 'non_submitting',
    holds: [hold(linked), hold(sibling)],
  });
  for (const report of [
    await source.apiReport(),
    await source.exportReport(),
  ]) {
    assert.equal(
      report.cases.find(
        ({ definition }) => definition.id === linked.definition.id,
      ).outcome,
      'inconclusive',
    );
    assert.deepEqual(
      report.cases.find(
        ({ definition }) => definition.id === sibling.definition.id,
      ),
      sibling,
    );
    assert.equal(writeWarnings(report).length, 1);
  }
  assert.ok(
    source.holdReads.every(
      (read) => read[2].length === 1 && read[2][0] === linked.definition.id,
    ),
  );
});

test('export prioritizes reconciliation notices within the report warning limit', async () => {
  const source = fixture({
    holds: [hold(sample.cases[3])],
    findings: [
      {
        ...sample.findings[0],
        evidenceRefs: Array.from({ length: 1000 }, (_, i) => uid(1000 + i)),
      },
    ],
  });
  const report = await source.exportReport();
  assert.equal(report.warnings.length, 1000);
  assert.match(report.warnings[0], /写操作结果未知/);
});

test('report, JSON, Markdown and ZIP project held retest conclusions without altering historical Findings or session data', async (t) => {
  const cases = structuredClone(sample.cases);
  cases.push({
    ...cases[0],
    definition: { ...cases[0].definition, id: uid(605) },
    verdict: {
      ...cases[0].verdict,
      id: uid(606),
      caseId: uid(605),
      attemptId: uid(607),
    },
  });
  const retests = ['fixed', 'fixed', 'recurred', 'recurred', 'fixed'].map(
    (outcome, i) => ({
      findingId: uid(600 + i),
      title: `Earlier finding ${i}`,
      caseId: (i === 4 ? cases.at(-1) : cases[i]).definition.id,
      outcome,
      recurrenceFindingId:
        i === 2 ? sample.findings[0].id : i === 3 ? uid(623) : null,
    }),
  );
  for (const [i, retest] of retests.entries())
    (i === 4 ? cases.at(-1) : cases[i]).definition.retestOf = retest.findingId;
  const findings = [
    { ...sample.findings[0], recurrenceOf: retests[2].findingId },
    {
      ...sample.findings[0],
      id: uid(623),
      title: 'A pending recurrence',
      caseIds: [retests[3].caseId],
      recurrenceOf: retests[3].findingId,
    },
    {
      ...sample.findings[0],
      id: uid(625),
      title: 'An independent recurrence',
      caseIds: [],
      recurrenceOf: retests[2].findingId,
    },
  ];
  const storedFindings = structuredClone(findings);
  const session = {
    objective: 'Recheck earlier findings',
    round: 1,
    status: 'complete',
    plan: '',
    caseIds: cases.map((c) => c.definition.id),
    exploredUrls: [],
    coverageGaps: ['Existing independent gap'],
    summary: '全部用例通过，保存成功。',
    history: [],
    retests,
  };
  const storedSession = structuredClone(session);
  const holds = [
    hold(cases[0]),
    hold(cases[2]),
    hold(cases[3], { outcome: 'pending' }),
    hold(cases.at(-1), { outcome: 'pending' }),
  ];
  const source = fixture({ cases, session, findings, holds });
  const apiReport = await source.apiReport();
  const report = await source.exportReport();
  const json = JSON.parse(await source.exportViaApi(t, 'json'));
  const markdown = (await source.exportViaApi(t, 'markdown')).toString('utf8');
  const zip = unpackZip(await source.exportViaApi(t, 'zip'));
  const zipped = JSON.parse(zip.get('report.json').data.toString('utf8'));
  for (const current of [
    apiReport,
    report,
    json,
    zipped,
    ...source.exportSnapshots,
  ]) {
    assert.deepEqual(current.cases, apiReport.cases);
    assert.deepEqual(current.summary, apiReport.summary);
    assert.deepEqual(current.session.retests, [
      { ...retests[0], outcome: 'inconclusive' },
      retests[1],
      { ...retests[2], outcome: 'inconclusive', recurrenceFindingId: null },
      { ...retests[3], outcome: 'inconclusive', recurrenceFindingId: null },
      { ...retests[4], outcome: 'inconclusive' },
    ]);
    assert.doesNotMatch(current.session.summary, /全部用例通过|保存成功/);
    assert.match(current.session.summary, /通过 1 条.*无结论 3 条/);
    assert.equal(current.summary.issueFound, 0);
    assert.match(
      current.session.summary,
      /已修复 1 项，又出现 0 项，无结论或待定 4 项/,
    );
    assert.deepEqual(current.session.coverageGaps, session.coverageGaps);
    const warnings = writeWarnings(current);
    assert.ok(warnings.some((w) => w.includes(retests[0].caseId)));
    assert.ok(!warnings.some((w) => w.includes(retests[4].caseId)));
    assert.deepEqual(
      current.findings,
      storedFindings,
      'preserve raw recurrence evidence',
    );
  }
  for (const md of [markdown, zip.get('report.md').data.toString('utf8')]) {
    assert.match(md, /复测确认已修复：1\n/);
    assert.match(
      md,
      /已修复又出现：1\n/,
      'only the independent recurrence counts',
    );
    assert.match(md, /仅有历史问题关联、复测未确认：2\n/);
    assert.match(md, /复测没有结论：4\n/);
    assert.match(md, /历史再次出现关联.*关联复测未确认/);
  }
  assert.equal(
    source.holdReads.length,
    5,
    'reuse the case projection for session outcomes',
  );

  // Settling only the pending entries restores their former current
  // results without rewriting the session or clearing any unrelated unknown.
  holds.splice(2);
  const settled = await source.apiReport();
  assert.deepEqual(settled.session.retests[3], retests[3]);
  assert.deepEqual(settled.session.retests[4], retests[4]);
  assert.equal(settled.session.retests[0].outcome, 'inconclusive');
  assert.equal(settled.summary.passed, 2);
  assert.doesNotMatch(settled.warnings.join('\n'), /尚在结算/);
  assert.match(renderMarkdownReport(settled), /已修复又出现：2\n/);
  assert.deepEqual(session, storedSession);
  assert.deepEqual(findings, storedFindings);
});

test('case list, report and Markdown no longer assert a held historical recurrence without a SessionRetest row', async () => {
  const historical = structuredClone(sample.cases[2]);
  const technicalSmoke = structuredClone(sample.cases[0]);
  const stored = structuredClone(historical);
  const occurrence = { ...sample.findings[0], recurrenceOf: uid(641) };
  const wantedOutcome = 'ACTION_WRITE_PENDING';
  for (const independent of [false, true]) {
    const clearIssue = {
      ...historical,
      definition: { ...historical.definition, id: uid(642) },
      verdict: {
        ...historical.verdict,
        id: uid(643),
        caseId: uid(642),
        attemptId: uid(644),
      },
    };
    const source = fixture({
      cases: [historical, technicalSmoke, ...(independent ? [clearIssue] : [])],
      holds: [hold(historical, { outcome: 'pending' })],
      findings: [
        {
          ...occurrence,
          caseIds: [
            ...occurrence.caseIds,
            ...(independent ? [clearIssue.definition.id] : []),
          ],
        },
      ],
    });
    const api = await source.apiReport();
    const exported = await source.exportReport();
    assert.equal(api.session, undefined);
    assert.deepEqual((await source.apiCases()).items, api.cases);
    assert.deepEqual(api.cases, exported.cases);
    const current = await source.apiCase(historical.definition.id);
    assert.equal(current.outcome, 'inconclusive');
    assert.equal(current.verdict.reasonCode, wantedOutcome);
    assert.ok(
      current.verdict.criterionResults.every(
        ({ result }) => result === 'unknown',
      ),
    );
    assert.equal(api.summary.issueFound, Number(independent));
    assert.equal(api.summary.passed, 1);
    assert.deepEqual(
      (await source.apiAttempts(historical.definition.id)).items[0].verdict,
      stored.verdict,
    );
    const markdown = renderMarkdownReport(exported);
    assert.match(
      markdown,
      new RegExp(`已修复又出现：${Number(independent)}\\n`),
    );
    assert.equal(markdown.includes('关联复测未确认'), !independent);
    assert.deepEqual(historical, stored);
  }
});

test('settling a pending-only hold restores the original session overview without retaining a pending notice', async () => {
  const findingId = uid(665);
  const record = {
    ...sample.cases[0],
    definition: { ...sample.cases[0].definition, retestOf: findingId },
  };
  const session = {
    objective: 'Verify a previous fix',
    round: 1,
    status: 'complete',
    plan: '',
    caseIds: [record.definition.id],
    exploredUrls: [],
    coverageGaps: [],
    history: [],
    summary: '这条用例通过，复测确认修复。',
    retests: [
      {
        findingId,
        title: 'Previous fix',
        caseId: record.definition.id,
        outcome: 'fixed',
      },
    ],
  };
  const originalSession = structuredClone(session);
  const holds = [hold(record, { outcome: 'pending' })];
  const source = fixture({ cases: [record], session, holds });
  const waiting = await source.apiReport();
  assert.equal(waiting.cases[0].outcome, 'inconclusive');
  assert.equal(waiting.session.retests[0].outcome, 'inconclusive');
  assert.notEqual(waiting.session.summary, session.summary);
  assert.match(waiting.session.summary, /尚未结算/);
  assert.doesNotMatch(waiting.session.summary, /需人工核对/);
  assert.match(waiting.warnings.join('\n'), /尚在结算/);
  assert.deepEqual(writeWarnings(waiting), []);
  assert.deepEqual(session, originalSession);

  holds.pop();
  for (const settled of [
    await source.apiReport(),
    await source.exportReport(),
  ]) {
    assert.deepEqual(settled.cases[0], record);
    assert.equal(settled.summary.passed, 1);
    assert.deepEqual(settled.session, originalSession);
    assert.doesNotMatch(settled.warnings.join('\n'), /尚在结算|需人工核对/);
  }
});

test('a held requested Finding is reported separately from unlinked technical smoke, even with no case or session', async () => {
  const findingId = uid(666);
  const aliasId = uid(667);
  const groups = new Map([
    [aliasId, { findingId, memberIds: [findingId, aliasId] }],
  ]);
  for (const [cases, outcome] of [
    [
      [
        {
          ...sample.cases[0],
          definition: { ...sample.cases[0].definition, title: 'Entry smoke' },
        },
      ],
      'unknown',
    ],
    [[], 'pending'],
  ]) {
    const sourceCaseId = uid(668);
    const source = fixture({
      cases,
      taskIntent: 'reproduce',
      requestedIds: [aliasId],
      groups,
      sourceHolds: [
        {
          ...hold(sample.cases[0]),
          subject_id: findingId,
          outcome,
          source_case_id: sourceCaseId,
        },
      ],
    });
    for (const report of [
      await source.apiReport(),
      await source.exportReport(),
    ]) {
      assert.equal(report.summary.passed, cases.length);
      assert.deepEqual(report.cases, cases);
      assert.ok(
        report.warnings.some((w) => w.includes(`点名复测问题（${findingId}）`)),
      );
      assert.ok(
        report.warnings.some((w) => w.includes(`来源用例 ${sourceCaseId}`)),
      );
      assert.ok(!report.warnings.some((w) => w.includes('Entry smoke')));
    }
    assert.equal(source.holdReads.length, cases.length * 2);
    assert.deepEqual(
      source.sourceReads,
      Array.from({ length: 2 }, () => [source.run.projectId, [findingId]]),
    );
  }
});

test('a persisted alias case gets only its exact source warning, not a second unlinked Finding warning', async () => {
  const findingId = uid(666);
  const alias = uid(667);
  const sourceCaseId = uid(669);
  const sourceRunId = uid(670);
  const cases = [
    {
      ...sample.cases[0],
      definition: { ...sample.cases[0].definition, retestOf: alias },
    },
  ];
  const source = fixture({
    cases,
    holds: [
      hold(cases[0], {
        source_case_id: sourceCaseId,
        source_run_id: sourceRunId,
      }),
    ],
    taskIntent: 'reproduce',
    requestedIds: [findingId],
    groups: new Map([
      [findingId, { findingId, memberIds: [findingId, alias] }],
    ]),
  });
  const report = await source.apiReport();
  assert.equal(report.summary.passed, 0);
  assert.match(
    report.cases[0].verdict.summary,
    new RegExp(`来源用例 ${sourceCaseId}.*${sourceRunId}`),
  );
  assert.equal(writeWarnings(report).length, 1);
  assert.doesNotMatch(report.warnings.join('\n'), /尚无关联用例/);
  assert.deepEqual(source.sourceReads, []);
});
