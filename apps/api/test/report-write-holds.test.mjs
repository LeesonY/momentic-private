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
import { mergeSessionFindings } from '../../../packages/orchestrator/dist/session-findings.js';
import { sessionFixture } from '../../../packages/orchestrator/test/fixtures/session.mjs';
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
        return { rows: [{ role: 'operator' }] };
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
      if (sql === 'SELECT project_id, run_id FROM run_cases WHERE id = $1') {
        const match = cases.find((c) => c.definition.id === values[0]);
        return {
          rows: match ? [{ project_id: run.projectId, run_id: run.id }] : [],
        };
      }
      if (sql.includes('public.run_case_records(')) {
        assert.deepEqual(values.slice(0, 2), [run.projectId, run.id]);
        assert.match(
          sql,
          /^SELECT project_id, run_id, definition, verdict, outcome FROM public\.run_case_records\(\$1, \$2(?:, ARRAY\[\$3\]::uuid\[\])?\)$/,
        );
        assert.equal(values.length, sql.includes('ARRAY[$3]::uuid[]') ? 3 : 2);
        const filteredIds = values.length === 3 ? [values[2]] : null;
        return {
          rows: cases
            .filter(
              (c) => !filteredIds || filteredIds.includes(c.definition.id),
            )
            .map((c) => ({ ...c, project_id: run.projectId, run_id: run.id })),
        };
      }
      if (sql.includes('public.run_final_valid_verdicts(')) {
        assert.equal(
          sql,
          'SELECT id, case_id, attempt_id, document FROM public.run_final_valid_verdicts($1, $2)',
        );
        assert.deepEqual(values, [run.projectId, run.id]);
        return {
          rows: cases
            .filter((c) => c.verdict)
            .map((c) => ({
              id: c.verdict.id,
              case_id: c.definition.id,
              attempt_id: c.verdict.attemptId,
              document: c.verdict,
            })),
        };
      }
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

function frozenRetestFixture(outcome = 'passed') {
  const actual = structuredClone(sample.cases[outcome === 'passed' ? 0 : 2]);
  const sibling = structuredClone(sample.cases[1]);
  const findingId = uid(890);
  const oldClaim =
    outcome === 'passed' ? '已确认 890 修复' : '已确认 890 再次出现';
  actual.definition.retestOf = findingId;
  actual.verdict.summary = oldClaim;
  actual.verdict.verified = [oldClaim];
  actual.verdict.criterionResults[0].reason = oldClaim;
  actual.verdict.gaps = [`旧尝试：${oldClaim}`];
  const frozen = {
    findingId,
    title: '点名问题 890',
    caseId: actual.definition.id,
    verdictId: actual.verdict.id,
    outcome: 'inconclusive',
    recurrenceFindingId: null,
  };
  const session = {
    objective: '核对原问题',
    round: 2,
    status: 'complete',
    plan: '',
    caseIds: [actual.definition.id, sibling.definition.id],
    exploredUrls: [],
    coverageGaps: ['独立覆盖缺口保留'],
    summary: oldClaim,
    history: [],
    retests: [frozen],
  };
  return { actual, sibling, findingId, oldClaim, frozen, session };
}

test('v6-C #11: settled ledger does not republish a frozen fix in case reads, reports, or new exports', async (t) => {
  const { actual, sibling, oldClaim, frozen, session } = frozenRetestFixture();
  const stored = structuredClone({ actual, sibling, session });
  const holds = [hold(actual, { outcome: 'pending' })];
  const inputs = {
    cases: [actual, sibling],
    findings: [],
    session,
    actionPolicy: 'non_submitting',
  };
  const source = fixture({ ...inputs, holds });
  assert.equal((await source.apiReport()).summary.passed, 1);
  const pendingCase = await source.apiCase(actual.definition.id);
  assert.equal(pendingCase.verdict.reasonCode, 'ACTION_WRITE_PENDING');
  assert.match(pendingCase.verdict.summary, /尚在结算/);
  const unknown = fixture({ ...inputs, holds: [hold(actual)] });
  const unknownCase = (await unknown.apiCases()).items[0];
  assert.equal(unknownCase.verdict.reasonCode, 'ACTION_OUTCOME_UNKNOWN');
  assert.match(unknownCase.verdict.summary, /需人工核对/);
  holds.length = 0; // Only the pending fixture settles normally.

  const report = await source.apiReport();
  assert.equal(report.summary.passed, 1);
  assert.doesNotMatch(unknownCase.verdict.summary, new RegExp(oldClaim));
  const built = await source.exportReport();
  const json = JSON.parse(await source.exportViaApi(t, 'json'));
  const markdown = (await source.exportViaApi(t, 'markdown')).toString('utf8');
  const zip = unpackZip(await source.exportViaApi(t, 'zip'));
  const zipped = JSON.parse(zip.get('report.json').data.toString('utf8'));
  for (const current of [
    report,
    built,
    json,
    zipped,
    ...source.exportSnapshots,
  ]) {
    assert.equal(current.summary.passed, 1);
    assert.equal(current.summary.inconclusive, 1);
    assert.equal(current.summary.evaluated, 1);
    assert.equal(current.summary.attempted, 2);
    assert.equal(current.run.stats.passed, 1);
    assert.equal(current.session.retests[0].outcome, 'inconclusive');
    assert.equal(current.session.retests[0].verdictId, frozen.verdictId);
    assert.deepEqual(current.session.coverageGaps, stored.session.coverageGaps);
    assert.doesNotMatch(current.session.summary, new RegExp(oldClaim));
    assert.doesNotMatch(current.session.summary, /尚在结算|尚未结算/);
    assert.match(current.session.summary, /复测.*无结论/);
    assert.deepEqual(
      current.cases[1],
      stored.sibling,
      'independent pass and evidence are untouched',
    );
    const projected = current.cases[0];
    assert.equal(projected.outcome, 'inconclusive');
    assert.equal(projected.verdict.status, 'inconclusive');
    assert.equal(projected.verdict.reasonCode, 'RETEST_INCONCLUSIVE');
    assert.equal(projected.verdict.id, frozen.verdictId);
    assert.equal(projected.verdict.attemptId, actual.verdict.attemptId);
    assert.deepEqual(projected.verdict.verified, []);
    assert.equal(projected.verdict.criterionResults[0].result, 'unknown');
    assert.deepEqual(
      projected.verdict.criterionResults[0].evidenceRefs,
      stored.actual.verdict.criterionResults[0].evidenceRefs,
    );
    assert.doesNotMatch(
      JSON.stringify(projected.verdict),
      new RegExp(oldClaim),
    );
  }
  assert.deepEqual((await source.apiCases()).items, report.cases);
  assert.deepEqual(await source.apiCase(actual.definition.id), report.cases[0]);
  assert.deepEqual(await source.apiCase(sibling.definition.id), stored.sibling);
  assert.deepEqual(
    (await source.apiAttempts(actual.definition.id)).items[0].verdict,
    stored.actual.verdict,
  );
  for (const md of [markdown, zip.get('report.md').data.toString('utf8')]) {
    assert.doesNotMatch(md, new RegExp(oldClaim));
    assert.match(md, /\*\*通过\*\* \| 1 \|/);
    assert.match(md, /【无结论】虚构用例 1/);
    assert.match(md, /【通过】虚构用例 2/);
    assert.match(md, /复测没有结论：1/);
    assert.match(md, /历史执行证据/);
    assert.ok(md.includes(actual.verdict.criterionResults[0].evidenceRefs[0]));
  }
  assert.deepEqual({ actual, sibling, session }, stored);
});

test('v6-C #11: no freeze by case or finding alone, or from a different verdict', async () => {
  for (const change of [
    { verdictId: uid(891) },
    { verdictId: undefined },
    { caseId: uid(892) },
    { caseId: null },
    { findingId: uid(893) },
    { outcome: 'fixed' },
  ]) {
    const { actual, sibling, frozen, session } = frozenRetestFixture();
    session.retests = [{ ...frozen, ...change }];
    const cases = [actual, sibling];
    const source = fixture({ cases, session, findings: [] });
    assert.deepEqual((await source.apiCases()).items, cases);
    assert.deepEqual(await source.apiCase(actual.definition.id), actual);
    assert.equal((await source.apiReport()).summary.passed, 2);
  }
});

test('v6-C #11: a frozen recurrence is not a current case issue, but its historical Finding remains intact', async (t) => {
  const { actual, sibling, oldClaim, findingId, session } =
    frozenRetestFixture('issue_found');
  const finding = { ...sample.findings[0], recurrenceOf: uid(894) };
  const independent = {
    ...finding,
    id: uid(895),
    caseIds: [sibling.definition.id],
    recurrenceOf: uid(896),
  };
  const note = `缺陷再次出现：${finding.id} 与之前已关闭的 ${finding.recurrenceOf} 相同，按新问题待审核；历史问题。`;
  const other = `缺陷再次出现：${independent.id} 与之前禅道已解决的 ${independent.recurrenceOf} 相同，按新问题待审核；另一个问题。`;
  const wrongPrior = `缺陷再次出现：${finding.id} 与之前已关闭的 ${uid(897)} 相同，按新问题待审核；不属于这次复测。`;
  session.coverageGaps.push(note, other, wrongPrior);
  session.plannerGaps = [note, '仅当前规划的独立缺口'];
  const storedSession = structuredClone(session);
  const historical = `历史记录（关联复测未确认）：${note}`;
  const source = fixture({
    cases: [actual, sibling],
    session,
    findings: [finding, independent],
  });
  const report = await source.apiReport();
  const json = JSON.parse(await source.exportViaApi(t, 'json'));
  const markdown = (await source.exportViaApi(t, 'markdown')).toString('utf8');
  const zip = unpackZip(await source.exportViaApi(t, 'zip'));
  for (const current of [
    report,
    json,
    JSON.parse(zip.get('report.json').data.toString('utf8')),
  ]) {
    assert.equal(current.summary.passed, 1);
    assert.equal(current.summary.issueFound, 0);
    assert.equal(current.run.stats.issues, 0);
    assert.deepEqual(current.findings, [finding, independent]);
    assert.ok(current.coverageGaps.includes(historical));
    assert.ok(current.coverageGaps.includes(other));
    assert.ok(current.coverageGaps.includes(wrongPrior));
    assert.ok(!current.coverageGaps.includes(note));
    assert.ok(current.session.coverageGaps.includes(historical));
    assert.deepEqual(current.session.plannerGaps, [
      historical,
      '仅当前规划的独立缺口',
    ]);
  }
  assert.deepEqual(
    (await source.apiAttempts(actual.definition.id)).items[0].verdict,
    actual.verdict,
  );
  for (const md of [markdown, zip.get('report.md').data.toString('utf8')]) {
    assert.doesNotMatch(md, new RegExp(oldClaim));
    assert.match(md, /已修复又出现：1/); // Only the other stored recurrence.
    assert.match(md, /历史再次出现关联.*关联复测未确认/);
    assert.ok(md.includes(`- ${historical}`));
    assert.ok(!md.includes(`- ${note}`));
    assert.ok(md.includes(`- ${other}`));
  }
  assert.equal(actual.definition.retestOf, findingId);
  assert.deepEqual(session, storedSession);
});

test('v6-C #11: a frozen occurrence does not hide a recurrence with independent current case evidence', async () => {
  const { actual, findingId, session } = frozenRetestFixture('issue_found');
  const clear = structuredClone(actual);
  clear.definition.id = uid(898);
  delete clear.definition.retestOf;
  clear.verdict.id = uid(899);
  clear.verdict.caseId = clear.definition.id;
  clear.verdict.attemptId = uid(900);
  const finding = {
    ...sample.findings[0],
    recurrenceOf: findingId,
    caseIds: [actual.definition.id, clear.definition.id],
  };
  const note = `缺陷再次出现：${finding.id} 与之前已关闭的 ${findingId} 相同，按新问题待审核；独立问题证据。`;
  session.coverageGaps = [note];
  const source = fixture({
    cases: [actual, clear],
    session,
    findings: [finding],
  });
  const report = await source.apiReport();
  assert.equal(report.cases[0].outcome, 'inconclusive');
  assert.deepEqual(report.cases[1], clear);
  assert.equal(report.summary.issueFound, 1);
  assert.deepEqual(report.session.coverageGaps, [note]);
  const md = renderMarkdownReport(report);
  assert.match(md, /已修复又出现：1/);
  assert.ok(!md.includes('历史记录（关联复测未确认）'));
});

function independentIssueCase() {
  const clear = structuredClone(sample.cases[2]);
  clear.definition.id = uid(901);
  clear.verdict.id = uid(902);
  clear.verdict.caseId = clear.definition.id;
  clear.verdict.attemptId = uid(903);
  return clear;
}

async function reportAndExports(source, t) {
  const report = await source.apiReport();
  const json = JSON.parse(await source.exportViaApi(t, 'json'));
  const markdown = (await source.exportViaApi(t, 'markdown')).toString('utf8');
  const zip = unpackZip(await source.exportViaApi(t, 'zip'));
  return {
    reports: [report, json, JSON.parse(zip.get('report.json').data)],
    markdowns: [markdown, zip.get('report.md').data.toString('utf8')],
  };
}

test('v6-E #7: an unlinked frozen occurrence stays historical in standalone and ZIP Markdown', async (t) => {
  const { actual, sibling, oldClaim, session } =
    frozenRetestFixture('issue_found');
  const finding = { ...sample.findings[0], actual: oldClaim };
  const stored = structuredClone({ actual, finding, session });
  const inputs = { cases: [actual, sibling], findings: [finding], session };
  const source = fixture(inputs);
  const { reports, markdowns } = await reportAndExports(source, t);
  for (const report of reports) {
    assert.equal(report.summary.issueFound, 0);
    assert.equal(report.run.stats.issues, 0);
    assert.equal(report.cases[0].verdict.reasonCode, 'RETEST_INCONCLUSIVE');
    assert.deepEqual(report.findings, [stored.finding]);
  }
  assert.deepEqual(
    markdowns.map((md) => ({
      independent: /^## 4\..*（(\d+) 个独立问题）$/mu.exec(md)?.[1],
      newProblems: /^- 新问题：(\d+)$/mu.exec(md)?.[1],
      oldConfirmation: md.includes(oldClaim),
    })),
    Array.from({ length: 2 }, () => ({
      independent: '0',
      newProblems: '0',
      oldConfirmation: false,
    })),
  );
  for (const md of markdowns) {
    assert.match(md, /仅供历史查阅的问题（不计数）/);
    assert.ok(md.includes(`\`${finding.id}\``));
    assert.ok(!md.includes(`问题：${finding.title}`));
  }
  for (const outcome of ['pending', 'unknown']) {
    const live = await fixture({
      ...inputs,
      holds: [hold(actual, { outcome })],
    }).apiReport();
    assert.equal(
      live.cases[0].verdict.reasonCode,
      outcome === 'pending' ? 'ACTION_WRITE_PENDING' : 'ACTION_OUTCOME_UNKNOWN',
    );
    const md = renderMarkdownReport(live);
    assert.match(md, /新问题：0\n/);
    assert.ok(!md.includes(oldClaim));
  }
  assert.deepEqual(
    (await source.apiAttempts(actual.definition.id)).items[0].verdict,
    stored.actual.verdict,
  );
  assert.deepEqual({ actual, finding, session }, stored);
});

test('v6-E #7: an unrelated freeze, an ordinary live hold, and independent evidence do not hide an unlinked Finding', async () => {
  const { actual, frozen, session } = frozenRetestFixture('issue_found');
  const clear = independentIssueCase();
  const finding = sample.findings[0];
  // A live projection can mask a formerly recurred row, but it isn't a freeze.
  const published = {
    ...frozen,
    outcome: 'recurred',
    recurrenceFindingId: finding.id,
  };
  for (const [expectedIssues, source] of [
    [
      1,
      fixture({
        cases: [actual],
        findings: [finding],
        session: { ...session, retests: [{ ...frozen, verdictId: uid(904) }] },
      }),
    ],
    [
      0,
      fixture({
        cases: [actual],
        findings: [finding],
        session: { ...session, retests: [published] },
        holds: [hold(actual)],
      }),
    ],
    [
      1,
      fixture({
        cases: [actual, clear],
        findings: [
          { ...finding, caseIds: [...finding.caseIds, clear.definition.id] },
        ],
        session,
      }),
    ],
  ]) {
    const report = await source.apiReport();
    assert.equal(report.summary.issueFound, expectedIssues);
    const md = renderMarkdownReport(report);
    assert.match(md, /新问题：1\n/);
    assert.ok(md.includes(`**实际结果**：${finding.actual}`));
  }
});

async function knownOccurrenceFixture() {
  const data = frozenRetestFixture('issue_found');
  const { actual, sibling, findingId, session } = data;
  const merge = sessionFixture({ id: sample.run.id });
  const occurrence = merge.addFinding(actual, sample.findings[0]);
  const earlier = merge.addFinding(sibling, { id: uid(905), runId: uid(906) });
  const named = merge.addFinding(sibling, {
    id: findingId,
    runId: earlier.runId,
    knownFindingId: earlier.id,
  });
  const [note] = await mergeSessionFindings(merge.client, merge.run, [
    {
      findingId: occurrence.id,
      sameAs: named.id,
      reason: '之前运行也有相同现象。',
    },
  ]);
  const finding = merge.state.findings.get(occurrence.id).document;
  assert.equal(finding.knownFindingId, earlier.id);
  assert.notEqual(finding.knownFindingId, actual.definition.retestOf);
  assert.ok(
    note.startsWith(
      `已知问题：${finding.id} 与之前运行中的 ${earlier.id} 是同一个问题；`,
    ),
  );
  const unrelated = [
    note.replace(earlier.id, named.id),
    note.replace(finding.id, uid(907)),
    '独立缺口：审计检查未执行。',
  ];
  session.coverageGaps = [note, ...unrelated];
  session.plannerGaps = [...unrelated, note];
  return { ...data, finding, note, unrelated };
}

test('v6-E #8: mark only the server-generated known link, not the frozen retest source, in report and exports', async (t) => {
  const { actual, sibling, finding, session, note, unrelated } =
    await knownOccurrenceFixture();
  const stored = structuredClone({ finding, session });
  const source = fixture({
    cases: [actual, sibling],
    findings: [finding],
    session,
  });
  const { reports, markdowns } = await reportAndExports(source, t);
  const historical = `历史记录（关联复测未确认）：${note}`;
  assert.deepEqual(
    [
      ...reports.map((report) =>
        report.coverageGaps.find((gap) => gap.endsWith(note)),
      ),
      ...markdowns.map((md) =>
        md
          .split('\n')
          .find((line) => line.endsWith(note))
          ?.slice(2),
      ),
    ],
    Array(5).fill(historical),
  );
  for (const report of reports) {
    assert.equal(report.summary.issueFound, 0);
    assert.deepEqual(report.findings, [stored.finding]);
    assert.deepEqual(report.session.coverageGaps, [historical, ...unrelated]);
    assert.deepEqual(report.session.plannerGaps, [...unrelated, historical]);
    for (const gap of unrelated) assert.ok(report.coverageGaps.includes(gap));
    assert.ok(!report.coverageGaps.includes(note));
  }
  for (const md of markdowns) {
    assert.match(md, /再次出现的已知问题：0\n/);
    assert.ok(!md.includes(`- ${note}`));
    for (const gap of unrelated) assert.ok(md.includes(`- ${gap}\n`));
  }
  assert.deepEqual({ finding, session }, stored);
});

test('v6-E #8: an independent issue or exact confirmed recurrence leaves the known gap current', async () => {
  const { actual, frozen, finding, session, note } =
    await knownOccurrenceFixture();
  const clear = independentIssueCase();
  const currentOnly = {
    ...finding,
    caseIds: [...finding.caseIds, clear.definition.id],
  };
  const recurred = {
    ...frozen,
    caseId: clear.definition.id,
    verdictId: clear.verdict.id,
    outcome: 'recurred',
    recurrenceFindingId: finding.id,
  };
  for (const source of [
    fixture({ cases: [actual, clear], findings: [currentOnly], session }),
    fixture({
      cases: [actual, clear],
      findings: [finding],
      session: { ...session, retests: [frozen, recurred] },
    }),
  ]) {
    const report = await source.apiReport();
    assert.equal(report.cases[0].outcome, 'inconclusive');
    assert.deepEqual(report.cases[1], clear);
    assert.equal(report.summary.issueFound, 1);
    assert.deepEqual(report.session.coverageGaps, session.coverageGaps);
    assert.deepEqual(report.session.plannerGaps, session.plannerGaps);
    const md = renderMarkdownReport(report);
    assert.match(md, /再次出现的已知问题：1\n/);
    assert.ok(md.includes(`- ${note}\n`));
  }
});
