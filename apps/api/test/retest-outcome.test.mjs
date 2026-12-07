import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { toApiErrorResponse } from '../dist/errors.js';
import { Router } from '../dist/router.js';
import {
  registerRetestRoutes,
  retestModelProfileId,
  retestOutcome,
} from '../dist/routes/retests.js';
import {
  registerRunRoutes,
  startTrustedSmokeRun,
} from '../dist/routes/runs.js';

test('a run that ended leaves no retest in progress', () => {
  // A retest cancelled or failed before a verdict is no longer "复测中".
  assert.equal(retestOutcome('pending', 'cancelled', true), 'inconclusive');
  assert.equal(retestOutcome('pending', 'failed', false), 'not_run');
  assert.equal(retestOutcome(undefined, 'completed', false), 'not_run');
  assert.equal(retestOutcome(undefined, 'cancelled', true), 'inconclusive');
  // A decided outcome stands; a running retest is still in progress.
  assert.equal(retestOutcome('recurred', 'cancelled', true), 'recurred');
  assert.equal(retestOutcome('fixed', 'completed', true), 'fixed');
  assert.equal(retestOutcome('pending', 'running', true), 'pending');
  assert.equal(retestOutcome(undefined, 'queued', false), 'pending');
});

test("a retest uses the named model, else the reporting run's model", () => {
  const original = '11111111-1111-4111-8111-111111111111';
  const named = '22222222-2222-4222-8222-222222222222';
  assert.equal(retestModelProfileId(undefined, original), original);
  assert.equal(retestModelProfileId({}, original), original);
  assert.equal(
    retestModelProfileId({ modelProfileId: named }, original),
    named,
  );
  assert.equal(
    retestModelProfileId({ modelProfileId: named }, undefined),
    named,
  );
  assert.equal(retestModelProfileId(undefined, undefined), undefined);
  for (const invalidBody of [null, 42, 'wrong-root', []])
    assert.throws(() => retestModelProfileId(invalidBody, original), {
      code: 'VALIDATION_ERROR',
    });
  for (const bad of [null, 'not-a-uuid', 42, ''])
    assert.throws(
      () => retestModelProfileId({ modelProfileId: bad }, original),
      { code: 'VALIDATION_ERROR' },
    );
});

const sample = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/report.sample.json', import.meta.url),
  ),
);
const heldFindingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherFindingId = sample.findings[0].id;
const environmentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const aliasId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const router = new Router();
registerRetestRoutes(router);
registerRunRoutes(router);

function retestFixture({
  outcome = 'unknown',
  holdOn = 'source',
  heldIds = [heldFindingId],
  status = 'completed',
  actionPolicy = 'approved_workflows',
  role = 'owner',
  taskIntent = 'reproduce',
  requestedIds = [heldFindingId],
  visibleIds = [heldFindingId, aliasId, otherFindingId],
} = {}) {
  const writeScope = runScope(sample.run.effectiveConfig.allowedOrigins);
  const run = {
    ...sample.run,
    status,
    effectiveConfig: {
      ...sample.run.effectiveConfig,
      actionPolicy,
      taskIntent,
      retestFindingIds: requestedIds,
      ...(actionPolicy === 'approved_workflows' ? { writeScope } : {}),
    },
  };
  const finding = {
    ...sample.findings[0],
    id: heldFindingId,
    title: 'Retained source problem',
    actual: 'The retained finding’s actual result',
  };
  const holdQueries = [];
  const groupQueries = [];
  const sourceReads = [];
  const starts = [];
  const client = {
    async query(sql, values) {
      if (sql.includes('SELECT project_id,run_id FROM findings'))
        return {
          rows: visibleIds.includes(values[0].toLowerCase())
            ? [{ project_id: run.projectId, run_id: run.id }]
            : [],
        };
      if (sql.includes('SELECT a.subject_id,a.finding_id,m.member_id')) {
        groupQueries.push(values);
        assert.equal(values[0], run.projectId);
        assert.match(sql, /f\.project_id=\$1 AND f\.run_id=a\.run_id/);
        assert.doesNotMatch(sql, /recurrenceOf|knownFindingId/);
        return {
          rows: values[1]
            .filter((id) => visibleIds.includes(id))
            .flatMap((id) => {
              const retained = id === aliasId ? heldFindingId : id;
              if (!visibleIds.includes(retained)) return [];
              return (
                retained === heldFindingId ? [retained, aliasId] : [retained]
              )
                .filter((member) => visibleIds.includes(member))
                .map((member) => ({
                  subject_id: id,
                  finding_id: retained,
                  member_id: member,
                }));
            }),
        };
      }
      if (sql.includes('FROM findings f JOIN runs r')) {
        sourceReads.push(values);
        assert.deepEqual(values.slice(1), [run.projectId, run.id]);
        assert.match(sql, /f\.id=\$1 AND f\.project_id=\$2 AND f\.run_id=\$3/);
        return {
          rows: visibleIds.includes(values[0])
            ? [
                {
                  project_id: run.projectId,
                  run_id: run.id,
                  document:
                    values[0] === heldFindingId
                      ? finding
                      : { ...sample.findings[0], id: values[0] },
                  environment_id: environmentId,
                  auth_profile_id: null,
                },
              ]
            : [],
        };
      }
      if (
        sql.includes(
          'SELECT project_id,environment_id,auth_profile_id FROM runs',
        )
      )
        return {
          rows: [
            {
              project_id: run.projectId,
              environment_id: environmentId,
              auth_profile_id: null,
            },
          ],
        };
      if (sql.includes('SELECT document FROM run_sessions'))
        return {
          rows: [{ document: { summary: 'Historical previous-run overview' } }],
        };
      if (sql.includes('AS role FROM projects')) return { rows: [{ role }] };
      if (sql.includes('AS dto FROM runs')) return { rows: [{ dto: run }] };
      if (sql.includes('a.business_write_kind')) {
        holdQueries.push(values);
        assert.equal(
          values.length,
          2,
          'admission reads named Findings, not all cases of the previous run',
        );
        assert.match(sql, /c\.run_id=f\.run_id/);
        assert.match(sql, /c\.id=f\.case_id OR f\.document->'caseIds'/);
        assert.match(
          sql,
          /lower\(c\.document->>'retestOf'\)=m\.member_id::text/,
        );
        return {
          rows: !outcome
            ? []
            : values[1]
                .filter((id) => heldIds.includes(id))
                .flatMap((id) =>
                  (Array.isArray(outcome) ? outcome : [outcome]).map(
                    (value) => ({
                      subject_id: id,
                      outcome: value,
                      task_id: holdOn === 'source' ? run.id : uid(411),
                      source_run_id: holdOn === 'source' ? run.id : uid(412),
                      source_case_id: uid(413),
                      step_id: null,
                      seq: 3,
                      tool_name: 'click',
                      kind: 'submit',
                    }),
                  ),
                ),
        };
      }
      if (sql.includes('SELECT 1 FROM projects')) return { rowCount: 1 };
      if (sql.includes('FROM project_members')) return { rows: [{ role }] };
      if (sql.includes('SELECT default_model_profile_id'))
        return {
          rows: [
            {
              default_model_profile_id:
                run.effectiveConfig.models.coordinator.profileId,
            },
          ],
        };
      if (sql.includes('SELECT 1 FROM model_profile_grants'))
        return { rowCount: 1 };
      if (sql.includes('JOIN model_profile_versions'))
        return { rows: [{ version: 1, status: 'active' }] };
      if (sql.includes('FROM knowledge k')) return { rows: [] };
      if (
        sql.includes('FROM run_waiting(') ||
        /^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) run_waiting_read$/.test(
          sql,
        )
      )
        return { rows: [] };
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  const user = { id: run.creatorId };
  const ctx = {
    method: 'POST',
    headers: {
      cookie: 'session=test-fixture-cookie',
      'idempotency-key': 'follow-up-test',
    },
    res: {},
    requestId: run.id,
    api: {
      accountsRepo: { authenticate: async () => user },
      db: { actor: async (_actor, callback) => callback(client) },
      // A frozen approval bypasses DNS; all run creation remains in memory.
      configRepo: {
        get: async () => ({
          allowedOrigins: run.effectiveConfig.allowedOrigins,
          version: 1,
        }),
      },
      coordinator: {
        start: async (_actor, input, config) => {
          starts.push({ input, config });
          return { ...run, effectiveConfig: config, status: 'queued' };
        },
      },
    },
  };
  function route(pathname, body) {
    const { handler, params } = router.match('POST', pathname);
    return handler({ ...ctx, pathname, params, body });
  }
  return {
    direct: (id, body) => route(`/api/v1/findings/${id}/retest`, body),
    followUp: (expectedVersion = run.version) =>
      route(`/api/v1/runs/${run.id}/follow-up`, {
        expectedVersion,
        text: '继续核查已点名的问题',
      }),
    trusted: (intent, ids) =>
      startTrustedSmokeRun({
        ...ctx,
        actor: { userId: user.id },
        body: {
          projectId: run.projectId,
          environmentId,
          targetUrl: run.targetUrl,
          brief: 'Check the requested targets and exercise this flow',
          actionPolicy,
          taskIntent: intent,
          retestFindingIds: ids,
        },
      }),
    ctx,
    run,
    finding,
    holdQueries,
    groupQueries,
    sourceReads,
    starts,
  };
}

function runScope(origins) {
  return origins.map((origin) => new URL(origin).origin + '/');
}

test('direct retest resolves uppercase alias to the retained Finding before returning distinct 409 hold codes', async () => {
  for (const [outcome, holdOn, status, code, message] of [
    [
      'unknown',
      'source',
      'failed',
      'ACTION_OUTCOME_UNKNOWN',
      /结果未知.*第 3 步.*提交/,
    ],
    ['unknown', 'peer', 'completed', 'ACTION_OUTCOME_UNKNOWN', /结果未知/],
    ['pending', 'source', 'running', 'ACTION_WRITE_PENDING', /尚未结算/],
    [
      ['pending', 'unknown'],
      'peer',
      'running',
      'ACTION_OUTCOME_UNKNOWN',
      /结果未知/,
    ],
  ]) {
    const fixture = retestFixture({ outcome, holdOn, status });
    await assert.rejects(fixture.direct(aliasId.toUpperCase()), (error) => {
      const response = toApiErrorResponse(error, fixture.ctx.requestId);
      assert.equal(response.status, 409);
      assert.equal(response.body.code, code);
      assert.match(response.body.message, message);
      return true;
    });
    assert.deepEqual(fixture.groupQueries, [
      [fixture.run.projectId, [aliasId]],
    ]);
    assert.deepEqual(fixture.sourceReads, [
      [heldFindingId, fixture.run.projectId, fixture.run.id],
    ]);
    assert.deepEqual(fixture.holdQueries, [
      [fixture.run.projectId, [heldFindingId]],
    ]);
    assert.deepEqual(fixture.starts, []);
  }
});

test('direct retest resolves and reads holds only after project run authorization', async () => {
  const fixture = retestFixture({ role: 'viewer' });
  await assert.rejects(fixture.direct(aliasId), { code: 'FORBIDDEN' });
  assert.deepEqual(fixture.groupQueries, []);
  assert.deepEqual(fixture.holdQueries, []);
  assert.deepEqual(fixture.starts, []);
});

test('direct retest freezes the retained Finding and its brief, not the obsolete alias', async () => {
  const fixture = retestFixture({ outcome: null });
  const modelProfileId = uid(537);
  assert.equal(
    (await fixture.direct(aliasId, { modelProfileId })).status,
    'queued',
  );
  assert.equal(fixture.ctx.res.statusCode, 202);
  const [{ input, config }] = fixture.starts;
  assert.deepEqual(input.retestFindingIds, [heldFindingId]);
  assert.deepEqual(config.retestFindingIds, [heldFindingId]);
  assert.equal(input.modelProfileId, modelProfileId);
  assert.ok(input.brief.includes(fixture.finding.title));
  assert.ok(input.brief.includes(fixture.finding.actual));
});

test('direct retest cannot target a missing alias or an alias with no visible retained Finding', async () => {
  for (const visibleIds of [[], [aliasId]]) {
    const fixture = retestFixture({ visibleIds });
    await assert.rejects(fixture.direct(aliasId), { code: 'NOT_FOUND' });
    assert.deepEqual(fixture.sourceReads, []);
    assert.deepEqual(fixture.holdQueries, []);
    assert.deepEqual(fixture.starts, []);
  }
});

test('other findings in the same run and read-only sources are still retestable', async () => {
  for (const [id, options] of [
    [otherFindingId, { status: 'running' }],
    [heldFindingId, { actionPolicy: 'non_submitting' }],
  ]) {
    const fixture = retestFixture(options);
    assert.equal((await fixture.direct(id)).status, 'queued');
    assert.equal(fixture.ctx.res.statusCode, 202);
    assert.deepEqual(fixture.starts[0].input.retestFindingIds, [id]);
    assert.deepEqual(
      fixture.holdQueries,
      options.actionPolicy === 'non_submitting'
        ? []
        : [
            [fixture.run.projectId, [id]],
            [fixture.run.projectId, [id]],
          ],
    );
  }
});

test('dedicated follow-up inherits and revalidates its frozen ID group, not the previous run’s unrelated cases', async () => {
  const fixture = retestFixture({
    requestedIds: [
      aliasId.toUpperCase(),
      heldFindingId,
      aliasId,
      otherFindingId,
    ],
    heldIds: [uid(470)], // unrelated work does not hold the named targets
  });
  const run = await fixture.followUp();
  assert.equal(fixture.ctx.res.statusCode, 202);
  assert.equal(run.status, 'queued');
  assert.equal(run.effectiveConfig.previousRunId, fixture.run.id);
  assert.equal(run.effectiveConfig.taskIntent, 'reproduce');
  assert.equal(run.effectiveConfig.actionPolicy, 'approved_workflows');
  assert.deepEqual(
    run.effectiveConfig.writeScope,
    fixture.run.effectiveConfig.writeScope,
  );
  assert.deepEqual(fixture.starts[0].input.retestFindingIds, [
    heldFindingId,
    otherFindingId,
  ]);
  assert.deepEqual(run.effectiveConfig.retestFindingIds, [
    heldFindingId,
    otherFindingId,
  ]);
  assert.deepEqual(fixture.groupQueries, [
    [fixture.run.projectId, [aliasId, heldFindingId, otherFindingId]],
  ]);
  assert.deepEqual(fixture.holdQueries, [
    [fixture.run.projectId, [heldFindingId, otherFindingId]],
  ]);
  assert.deepEqual(fixture.run.effectiveConfig.retestFindingIds, [
    aliasId.toUpperCase(),
    heldFindingId,
    aliasId,
    otherFindingId,
  ]);
});

test('dedicated follow-up rejects a held or no-longer-visible target before starting a run', async () => {
  for (const [options, code] of [
    [{ outcome: 'pending' }, 'ACTION_WRITE_PENDING'],
    [{ outcome: 'unknown', holdOn: 'peer' }, 'ACTION_OUTCOME_UNKNOWN'],
    [{ visibleIds: [aliasId, otherFindingId] }, 'VALIDATION_ERROR'],
  ]) {
    const fixture = retestFixture({ requestedIds: [aliasId], ...options });
    await assert.rejects(fixture.followUp(), { code });
    assert.deepEqual(fixture.starts, []);
  }
  const stale = retestFixture();
  await assert.rejects(stale.followUp(stale.run.version + 1), {
    code: 'VERSION_CONFLICT',
  });
  assert.deepEqual(stale.groupQueries, []);
});

test('flow follow-up ignores optional prior offers; direct trusted mixed flow normalizes but does not reject offers on hold', async () => {
  const fixture = retestFixture({
    taskIntent: 'flow',
    requestedIds: [aliasId],
  });
  const followed = await fixture.followUp();
  assert.equal(followed.effectiveConfig.previousRunId, fixture.run.id);
  assert.equal(followed.effectiveConfig.retestFindingIds, undefined);
  assert.deepEqual(fixture.groupQueries, []);
  assert.deepEqual(fixture.holdQueries, []);
  const offered = await fixture.trusted('flow', [
    aliasId,
    otherFindingId,
    heldFindingId.toUpperCase(),
  ]);
  assert.deepEqual(offered.effectiveConfig.retestFindingIds, [
    heldFindingId,
    otherFindingId,
  ]);
  assert.deepEqual(fixture.holdQueries, []);
  await assert.rejects(fixture.trusted('reproduce', [aliasId]), {
    code: 'ACTION_OUTCOME_UNKNOWN',
  });
  assert.equal(fixture.starts.length, 2);
});

test('finding retest history includes persisted aliases, not recurrence peers, and pending conclusions restore after settlement', async () => {
  const projectId = sample.run.projectId;
  const entries = [
    ['completed', 'fixed', 'source'],
    ['running', 'recurred', 'local'],
    ['failed', 'fixed', 'foreign-case'],
    ['running', 'recurred', 'pending-write'],
    ['completed', 'recurred', 'read-only'],
    ['cancelled', 'pending', 'no-case'],
    ['running', undefined, 'asked-only'],
    ['completed', 'inconclusive', 'timed-out-first-verdict'],
    ['completed', 'fixed', 'deleted'],
    ['completed', 'fixed', 'historical-link-only'],
  ].map(([status, outcome, scenario], i) => ({
    scenario,
    run: {
      ...sample.run,
      id: uid(700 + i),
      status,
      effectiveConfig: {
        ...sample.run.effectiveConfig,
        actionPolicy:
          scenario === 'read-only' ? 'non_submitting' : 'approved_workflows',
        ...(scenario === 'asked-only'
          ? { retestFindingIds: [aliasId.toUpperCase()] }
          : {}),
      },
    },
    ownedCaseId: uid(800 + i),
    retest: outcome
      ? {
          findingId:
            scenario === 'historical-link-only'
              ? otherFindingId
              : i % 2
                ? aliasId.toUpperCase()
                : heldFindingId,
          title: 'Original finding',
          caseId:
            scenario === 'no-case'
              ? null
              : scenario === 'foreign-case'
                ? uid(800)
                : uid(800 + i),
          outcome,
          recurrenceFindingId: outcome === 'recurred' ? uid(900) : null,
          ...(scenario === 'timed-out-first-verdict'
            ? { verdictId: sample.cases[0].verdict.id }
            : {}),
        }
      : null,
  }));
  const visible = entries.slice(0, 8);
  const stored = structuredClone(entries);
  const holdReads = [];
  let pending = true;
  const client = {
    async query(sql, values) {
      if (sql.includes('SELECT project_id FROM findings')) {
        assert.ok([heldFindingId, aliasId].includes(values[0].toLowerCase()));
        return { rows: [{ project_id: projectId }] };
      }
      if (sql.includes('SELECT a.subject_id,a.finding_id,m.member_id')) {
        assert.equal(values[0], projectId);
        return {
          rows: [heldFindingId, aliasId].map((member) => ({
            subject_id: values[1][0],
            finding_id: heldFindingId,
            member_id: member,
          })),
        };
      }
      if (sql.includes('FROM runs r LEFT JOIN run_sessions')) {
        assert.deepEqual(values, [projectId, [heldFindingId, aliasId]]);
        assert.match(
          sql,
          /r\.project_id=\$1 AND run_visible\(r\.project_id,r\.id\)/,
        );
        assert.match(sql, /lower\(e->>'findingId'\)=ANY\(\$2::text\[\]\)/);
        assert.match(sql, /lower\(requested\.id\)=ANY\(\$2::text\[\]\)/);
        assert.doesNotMatch(sql, /recurrenceOf|knownFindingId/);
        return {
          rows: entries
            .filter(
              ({ scenario, run, retest }) =>
                scenario !== 'deleted' &&
                [
                  retest?.findingId,
                  ...(run.effectiveConfig.retestFindingIds ?? []),
                ].some((id) => id && values[1].includes(id.toLowerCase())),
            )
            .map(({ run, retest }) => ({
              run_id: run.id,
              status: run.status,
              title: null,
              created_at: new Date(run.createdAt),
              retest,
            })),
        };
      }
      if (sql.includes('AS role FROM projects'))
        return { rows: [{ role: 'viewer' }] };
      if (sql.includes('AS dto, id FROM runs')) {
        assert.deepEqual(values, [
          projectId,
          visible.slice(0, 5).map(({ run }) => run.id),
        ]);
        return {
          rows: visible
            .filter(({ run }) => values[1].includes(run.id))
            .map(({ run }) => ({ id: run.id, dto: run })),
        };
      }
      if (sql.includes('a.business_write_kind')) {
        holdReads.push(values);
        assert.match(sql, /WHERE project_id=\$1 AND run_id=\$2 AND/);
        assert.match(sql, /f\.id::text=r\.retest_of/);
        assert.match(
          sql,
          /a\.auth_session_id IS NULL AND a\.business_write_kind IS NOT NULL/,
        );
        assert.doesNotMatch(
          sql,
          /lower\(c\.document->>'retestOf'\)=m\.member_id::text/,
        );
        const row = visible.find(
          ({ run }) => run.projectId === values[0] && run.id === values[1],
        );
        assert.deepEqual(values.slice(2), [[row.retest.caseId], []]);
        return {
          rows:
            row.ownedCaseId === row.retest.caseId &&
            (['source', 'local', 'read-only'].includes(row.scenario) ||
              (row.scenario === 'pending-write' && pending))
              ? [
                  {
                    subject_id: row.ownedCaseId,
                    outcome:
                      row.scenario === 'pending-write' ? 'pending' : 'unknown',
                    task_id: uid(1000),
                    step_id: null,
                    seq: null,
                    tool_name: 'click',
                    kind: 'save',
                  },
                ]
              : [],
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  async function history(findingId) {
    const method = 'GET';
    const pathname = `/api/v1/findings/${findingId}/retests`;
    const { handler, params } = router.match(method, pathname);
    const res = {};
    const { items } = await handler({
      params,
      method,
      pathname,
      headers: { cookie: 'session=test-fixture-cookie' },
      res,
      api: {
        accountsRepo: {
          authenticate: async () => ({ id: sample.run.creatorId }),
        },
        db: { actor: async (_actor, callback) => callback(client) },
      },
    });
    assert.equal(res.statusCode, 200);
    return items;
  }
  const items = await history(heldFindingId);
  assert.deepEqual(await history(aliasId.toUpperCase()), items);
  assert.deepEqual(
    items.map((item) => [
      item.runId,
      item.runStatus,
      item.caseId,
      item.outcome,
      item.recurrenceFindingId,
    ]),
    [
      'inconclusive',
      'inconclusive',
      'fixed',
      'inconclusive',
      'inconclusive',
      'not_run',
      'pending',
      'inconclusive',
    ].map((outcome, i) => [
      visible[i].run.id,
      visible[i].run.status,
      visible[i].retest?.caseId ?? null,
      outcome,
      outcome === 'recurred' ? visible[i].retest.recurrenceFindingId : null,
    ]),
  );
  pending = false;
  const settled = await history(aliasId);
  assert.equal(settled[3].outcome, 'recurred');
  assert.equal(
    settled[3].recurrenceFindingId,
    visible[3].retest.recurrenceFindingId,
  );
  assert.equal(
    settled[0].outcome,
    'inconclusive',
    'a separate unknown is not cleared by settlement',
  );
  assert.equal(
    settled[7].outcome,
    'inconclusive',
    'an actual pass withheld at the deadline is not a previously published fix',
  );
  assert.equal(settled[7].recurrenceFindingId, null);
  assert.equal(holdReads.length, 15);
  assert.deepEqual(entries, stored, 'history is never rewritten');
});
