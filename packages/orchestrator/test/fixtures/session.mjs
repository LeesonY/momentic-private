import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseContract } from '@localqa/contracts';
import { StorageError } from '@localqa/storage';
import { Coordinator } from '../../dist/core.js';

const RUN_STATS_EXCLUDES_DUPLICATES =
  /COALESCE\(f\.document->>'triageDisposition', 'open'\) <> 'duplicate'/.test(
    readFileSync(
      new URL('../../../storage/migrations/044_run_stats.sql', import.meta.url),
      'utf8',
    ),
  );

const example = JSON.parse(
  readFileSync(
    new URL('../../../../docs/examples/report.sample.json', import.meta.url),
    'utf8',
  ),
);
export const brief = '页面应显示订单明细';
export function proposal(extra = {}) {
  return {
    action: 'dispatch',
    rationale: '复查报告并继续测试',
    cases: [],
    exploreTargets: [],
    coverageGaps: [],
    ...extra,
  };
}
export function candidate(
  title = '订单明细',
  entryUrl = 'https://fixture.test/orders',
  step = '点击查看明细',
) {
  return {
    entryUrl,
    title,
    summary: '检查页面',
    preconditions: ['已有可用账号'],
    outline: [step],
    criteria: [
      {
        id: 'detail_visible',
        kind: 'semantic',
        description: brief,
        sourceKind: 'inferred',
        sourceRef: 'observation:owned',
        sourceQuote: '',
        locator: null,
        expectedValue: null,
      },
    ],
  };
}

/** SQL-aware test double: exercises service projections and writes, not the
 * PostgreSQL engine, migrations, RLS or confirmation/evidence triggers. */
export function sessionFixture(extra = {}, options = {}) {
  const run = parseContract('Run', {
    ...structuredClone(example.run),
    id: randomUUID(),
    projectId: randomUUID(),
    creatorId: randomUUID(),
    targetUrl: 'https://fixture.test/',
    executionMode: 'smoke',
    status: 'running',
    phase: 'execute',
    terminationReason: null,
    version: 1,
    budgetUsed: {
      activeSeconds: 0,
      actions: 0,
      modelCalls: 0,
      reproductions: 0,
      totalTokens: 0,
    },
    effectiveConfig: {
      ...structuredClone(example.run.effectiveConfig),
      allowedOrigins: ['https://fixture.test'],
      taskIntent: 'flow',
      writeScope: [],
      budget: {
        ...example.run.effectiveConfig.budget,
        maxCases: 30,
        maxPages: 30,
      },
    },
    ...extra,
  });
  // Test-only login wiring: the fake SQL client projects these into the
  // signIn context queries; the real profile document never leaves storage.
  const authProfile = options.authProfile ?? null;
  if (authProfile)
    run.effectiveConfig.authProfileVersion = authProfile.version ?? 1;
  const authSessions = options.authSessions ?? [];
  const credentialSignInFailures = options.credentialSignInFailures ?? [];
  const authBreakerOpen = options.authBreakerOpen ?? false;
  const state = {
    session: parseContract('SessionReport', {
      objective: brief,
      round: 1,
      status: 'reviewing',
      plan: '',
      caseIds: [],
      exploredUrls: [],
      coverageGaps: [],
      summary: '',
      history: [],
    }),
    cases: new Map(),
    jobs: new Map(),
    attempts: [],
    findings: new Map(),
    artifacts: new Map(),
    reproductionEvidence: new Map(),
    references: [],
    updates: [],
    queries: [],
    events: [],
    enqueued: [],
    changes: [],
    inputs: [],
    seq: 0,
    budget: {
      limits: run.effectiveConfig.budget,
      used: run.budgetUsed,
      reserved: {},
    },
  };
  const addJob = (
    caseId,
    {
      role = 'executor',
      stage = 'execute',
      status = 'succeeded',
      attempt = 1,
      result = {},
    } = {},
  ) => {
    const document = parseContract('Task', {
      id: randomUUID(),
      runId: run.id,
      caseId,
      role,
      status,
      attempt,
      summary: stage,
      elapsedSeconds: 0,
    });
    const row = {
      id: document.id,
      project_id: run.projectId,
      run_id: run.id,
      case_id: caseId,
      role,
      status,
      attempt,
      document,
      result: { stage, ...result },
      fencing_token: '1',
      worker_id: 'fixture-worker',
    };
    state.jobs.set(row.id, row);
    return row;
  };
  const addAttempt = (
    definition,
    {
      job,
      outcome = 'blocked',
      summary = '上一次执行受阻',
      number,
      valid = true,
    } = {},
  ) => {
    job ??= addJob(definition.id);
    const attempt = {
      id: randomUUID(),
      caseId: definition.id,
      jobId: job.id,
      number:
        number ??
        Math.max(
          0,
          ...state.attempts
            .filter((a) => a.caseId === definition.id)
            .map((a) => a.number),
        ) + 1,
      valid,
      verdict: null,
    };
    if (outcome !== null)
      attempt.verdict = parseContract('Verdict', {
        id: randomUUID(),
        caseId: definition.id,
        attemptId: attempt.id,
        status: outcome,
        summary,
        reasonCode: outcome === 'passed' ? 'OBSERVED' : 'INSUFFICIENT_EVIDENCE',
        criterionResults: [],
        verified: outcome === 'passed' ? ['订单明细已显示'] : [],
        gaps: outcome === 'blocked' ? ['需要有效账号'] : [],
        createdAt: new Date().toISOString(),
      });
    state.attempts.push(attempt);
    return attempt;
  };
  const currentCase = (definition) => {
    const latest = state.attempts
      .filter(
        (a) =>
          a.caseId === definition.id &&
          state.jobs.get(a.jobId).role !== 'reproducer',
      )
      .sort((a, b) => b.number - a.number)[0];
    const verdict = latest?.valid ? latest.verdict : null;
    return parseContract('CaseRecord', {
      definition,
      verdict: verdict ?? null,
      outcome: verdict?.status ?? (latest ? 'inconclusive' : 'not_run'),
    });
  };
  const addCase = (outcome = 'blocked', patch = {}) => {
    const c = candidate();
    const definition = parseContract('CaseDefinition', {
      id: randomUUID(),
      projectId: run.projectId,
      runId: run.id,
      version: 1,
      title: c.title,
      summary: c.summary,
      preconditions: c.preconditions,
      outline: [`Navigate ${c.entryUrl}`, ...c.outline],
      criteria: [
        {
          id: 'detail_visible',
          kind: 'semantic',
          description: brief,
          sourceKind: 'user_spec',
          sourceRef: 'brief:owned',
        },
      ],
      ...patch,
    });
    state.cases.set(definition.id, definition);
    state.session.caseIds.push(definition.id);
    if (outcome !== 'not_run') addAttempt(definition, { outcome });
    return currentCase(definition);
  };
  const addFinding = (record, patch = {}) => {
    const document = parseContract('Finding', {
      id: randomUUID(),
      runId: run.id,
      caseIds: [record.definition.id],
      kind: 'functional',
      status: 'suspected',
      title: '订单明细缺失',
      severity: 'medium',
      expected: brief,
      actual: '页面显示 404',
      expectedSource: 'user_spec',
      reproSteps: record.definition.outline,
      evidenceRefs: [randomUUID()],
      reproductionRef: null,
      triageDisposition: 'open',
      version: 1,
      ...patch,
    });
    for (const id of document.evidenceRefs)
      state.artifacts.set(id, { projectId: run.projectId, runId: run.id });
    const attempt = state.attempts.filter(
      (a) => a.caseId === record.definition.id,
    )[0];
    state.findings.set(document.id, {
      id: document.id,
      case_id: record.definition.id,
      original_attempt_id: attempt?.id ?? randomUUID(),
      original_task_id: attempt?.jobId ?? randomUUID(),
      document,
    });
    return document;
  };
  const findingGroup = (id) => {
    let current = state.findings.get(id.toLowerCase())?.document;
    const runId = current?.runId;
    const seen = new Set();
    while (current?.duplicateOf) {
      if (seen.has(current.id)) return undefined;
      seen.add(current.id);
      current = state.findings.get(current.duplicateOf)?.document;
      if (current?.runId !== runId) return undefined;
    }
    return current?.id;
  };
  const scopedCases = () =>
    [...state.cases.values()].filter(
      (c) => c.projectId === run.projectId && c.runId === run.id,
    );
  const scopedFindings = () =>
    [...state.findings.values()].filter((f) => f.document.runId === run.id);
  const ownedArtifacts = (ids) =>
    ids.filter((id) => {
      const artifact = state.artifacts.get(id);
      return artifact?.projectId === run.projectId && artifact.runId === run.id;
    });
  const rows = (value = []) => ({ rows: value, rowCount: value.length });
  const client = {
    async query(sql, params = []) {
      state.queries.push({ sql, params });
      // The shared unit fixture has no PostgreSQL session, but heartbeat code
      // scopes lock_timeout before issuing the fenced queries.
      if (sql === "SET LOCAL lock_timeout = '3s'") return rows();
      if (
        sql.includes('action_intents a') &&
        sql.includes('business_write_kind')
      )
        return rows(); // shared read-only fixtures have no classified ledger
      if (sql.includes('SELECT a.subject_id,a.finding_id,m.member_id')) {
        assert.equal(params[0], run.projectId);
        return rows(
          params[1].flatMap((subject_id) => {
            const finding_id = findingGroup(subject_id);
            if (!finding_id) return [];
            return [...state.findings.keys()]
              .filter((id) => findingGroup(id) === finding_id)
              .map((member_id) => ({ subject_id, finding_id, member_id }));
          }),
        );
      }
      // Earlier runs of the same project: a fixture finding with another runId.
      if (sql.includes('AND id=$2 AND run_id<>$3'))
        return rows(
          [...state.findings.values()]
            .filter((f) => f.id === params[1] && f.document.runId !== params[2])
            .map((f) => ({ document: f.document })),
        );
      // Problems a retest session was started for, in any state.
      if (sql.includes('f.id = ANY($3::uuid[])'))
        return rows(
          [...state.findings.values()]
            .filter(
              (f) => params[2].includes(f.id) && f.document.runId !== params[1],
            )
            .map((f) => ({
              document: f.document,
              first_case: state.cases.get(f.document.caseIds[0]) ?? null,
            })),
        );
      if (sql.includes('AS legacy(case_id')) {
        assert.deepEqual(params.slice(0, 2), [run.projectId, run.id]);
        return rows(
          JSON.parse(params[2]).filter((legacy) => {
            const latest = state.events.findIndex(
              (e) =>
                e.type === 'case.result' &&
                e.payload.verdict.id === legacy.verdict_id,
            );
            const firstPublication = state.events.findIndex(
              (e) =>
                e.type === 'session.updated' &&
                e.payload.retests?.some(
                  (r) =>
                    r.findingId === legacy.finding_id &&
                    r.caseId === legacy.case_id &&
                    r.outcome === legacy.outcome,
                ),
            );
            return (
              latest > 0 &&
              (firstPublication === -1 || firstPublication < latest) &&
              state.events
                .slice(0, latest)
                .some(
                  (e) =>
                    e.type === 'case.result' &&
                    e.payload.definition.id === legacy.case_id &&
                    ['passed', 'issue_found'].includes(e.payload.outcome),
                )
            );
          }),
        );
      }
      // Earlier problems marked fixed (closed, or resolved/closed in ZenTao),
      // not recurred and not verified by another session (state.otherRetests).
      if (sql.includes("document->'retests'")) {
        const recurred = new Set(
          [...state.findings.values()]
            .map((f) => f.document.recurrenceOf)
            .filter(Boolean),
        );
        const settled = new Set(
          (state.otherRetests ?? [])
            .filter((r) => ['fixed', 'recurred'].includes(r.outcome))
            .map((r) => r.findingId),
        );
        return rows(
          [...state.findings.values()]
            .filter(
              (f) =>
                f.document.runId !== params[1] &&
                f.document.triageDisposition !== 'duplicate' &&
                !f.document.duplicateOf &&
                (f.document.triageDisposition === 'closed' ||
                  (['resolved', 'closed'].includes(
                    f.document.externalIssue?.status,
                  ) &&
                    f.document.externalIssue?.resolution === 'fixed')) &&
                !recurred.has(f.id) &&
                !settled.has(f.id),
            )
            .map((f) => ({
              document: f.document,
              first_case: state.cases.get(f.document.caseIds[0]) ?? null,
            })),
        );
      }
      if (sql.includes('JOIN runs r ON r.project_id=f.project_id'))
        return rows(
          [...state.findings.values()]
            .filter((f) => f.document.runId !== params[1])
            .map((f) => ({ document: f.document })),
        );
      if (
        sql.startsWith('SELECT j.run_id,r.event_seq,j.role,j.document,j.result')
      ) {
        const job = state.jobs.get(params[1]);
        return rows(
          job
            ? [
                {
                  run_id: job.run_id,
                  event_seq: String(state.seq),
                  role: job.role,
                  document: job.document,
                  result: job.result,
                },
              ]
            : [],
        );
      }
      if (
        sql.startsWith(
          'SELECT event_seq,version,status,phase,termination_reason FROM runs',
        )
      )
        return rows([
          {
            event_seq: String(state.seq),
            version: run.version,
            status: run.status,
            phase: run.phase,
            termination_reason: run.terminationReason,
          },
        ]);
      if (sql.startsWith('SELECT event_seq,version FROM runs'))
        return rows([{ event_seq: String(state.seq), version: run.version }]);
      if (sql.startsWith('SELECT event_seq FROM runs'))
        return rows([{ event_seq: String(state.seq) }]);
      if (
        sql.includes(
          'SELECT r.context_version,r.status,r.phase,r.completion,r.version',
        )
      )
        return rows([
          {
            context_version: run.contextVersion,
            status: run.status,
            phase: run.phase,
            completion: run.completion,
            version: run.version,
            termination_reason: run.terminationReason,
            budget_used: state.budget.used,
            event_seq: String(state.seq),
          },
        ]);
      if (sql.includes('SELECT r.event_seq,r.version,r.context_version'))
        return rows([
          {
            event_seq: String(state.seq),
            version: run.version,
            context_version: run.contextVersion,
            status: run.status,
            phase: run.phase,
            termination_reason: run.terminationReason,
            effective_config: run.effectiveConfig,
            budget_used: state.budget.used,
          },
        ]);
      if (sql.includes('SELECT id FROM runs')) return rows([{ id: run.id }]);
      if (sql.includes('INSERT INTO run_events')) {
        assert.equal(params[2], state.seq + 1);
        state.seq = params[2];
        state.events.push({
          type: params[3],
          payload: structuredClone(params[4]),
        });
        return rows();
      }
      if (sql.includes('SELECT CASE WHEN is_admin()'))
        return rows([{ role: 'admin' }]);
      if (sql.includes('SELECT jsonb_build_object')) {
        const records = scopedCases().map(currentCase);
        // The counts come from run_stats (migration 044); whether it leaves
        // duplicates out is read from that function's own definition.
        const excludeDuplicates =
          sql.includes(
            "COALESCE(f.document->>'triageDisposition','open')<>'duplicate'",
          ) ||
          (sql.includes('run_stats(') && RUN_STATS_EXCLUDES_DUPLICATES);
        return rows([
          {
            dto: {
              ...run,
              stats: {
                cases: records.length,
                passed: records.filter((c) => c.outcome === 'passed').length,
                issues: records.filter((c) => c.outcome === 'issue_found')
                  .length,
                blocked: records.filter((c) => c.outcome === 'blocked').length,
                findings: scopedFindings().filter(
                  (f) =>
                    !excludeDuplicates ||
                    f.document.triageDisposition !== 'duplicate',
                ).length,
              },
            },
          },
        ]);
      }
      if (sql.includes('SELECT run_id FROM run_sessions'))
        return rows([{ run_id: run.id }]);
      if (sql.includes('SELECT document FROM run_sessions'))
        return rows([{ document: state.session }]);
      if (sql.includes('UPDATE run_sessions SET document')) {
        state.session = parseContract('SessionReport', params[2]);
        return rows();
      }
      if (
        sql.includes('FROM run_messages') ||
        sql.includes('FROM run_knowledge_bindings') ||
        sql.includes('FROM page_snapshots')
      )
        return rows();
      if (sql.includes('FROM model_profile_versions'))
        return rows([
          {
            document: {
              id: run.effectiveConfig.models.assertion.profileId,
              name: 'fixture',
              endpoint: 'https://model.test/v1',
              configuredModelId: 'fixture',
              adapter: 'openai_compatible',
              dataBoundary: 'internal',
              capabilities: {
                structuredOutput: true,
                nativeTools: true,
                imageInput: false,
              },
              status: 'ready',
              version: 1,
            },
          },
        ]);
      if (
        sql.includes('FROM runs r JOIN auth_profiles p') &&
        sql.includes('FOR SHARE OF p')
      )
        return rows(
          authBreakerOpen
            ? [
                {
                  auth_profile_id: run.effectiveConfig.authProfileId,
                  auth_profile_version: run.effectiveConfig.authProfileVersion,
                },
              ]
            : [],
        );
      if (sql.includes('auth_profile_login_breaker_open('))
        return rows([{ open: authBreakerOpen }]);
      if (sql.includes('JOIN auth_profile_login_breakers b'))
        return rows([{ open: authBreakerOpen }]);
      if (sql.includes('FROM auth_profile_login_breakers'))
        return rows([{ open: authBreakerOpen }]);
      if (sql.includes("v.document->>'sharingPolicy' AS sharing_policy")) {
        const usable =
          authProfile &&
          authProfile.status === 'active' &&
          authProfile.mode !== 'none' &&
          !authProfile.revoked;
        return rows(
          usable
            ? [
                {
                  name: authProfile.name,
                  sharing_policy: authProfile.sharingPolicy,
                },
              ]
            : [],
        );
      }
      if (sql.includes("end_reason='signed_in'"))
        return rows([
          {
            succeeded: authSessions.filter(
              (session) => session.endReason === 'signed_in',
            ).length,
          },
        ]);
      if (sql.includes('signInFailure'))
        return rows([
          {
            failed: credentialSignInFailures.length,
            last_failure: credentialSignInFailures.at(-1) ?? null,
          },
        ]);
      if (sql.includes("document->>'summary'='auth'")) return rows();
      if (sql.includes('public.run_case_records(')) {
        assert.deepEqual(params.slice(0, 2), [run.projectId, run.id]);
        assert.match(
          sql,
          /^SELECT definition, verdict, outcome FROM public\.run_case_records\(\$1, \$2(?:, \$3::uuid\[\])?\)$/,
          'context must use the run-scoped SECURITY DEFINER run_case_records projection',
        );
        assert.equal(params.length, sql.includes('$3::uuid[]') ? 3 : 2);
        return rows(
          scopedCases()
            .filter((c) => !params[2] || params[2].includes(c.id))
            .map(currentCase),
        );
      }
      if (
        sql.startsWith(
          'SELECT * FROM case_attempts WHERE project_id=$1 AND run_id=$2 AND case_id=$3 AND task_id=$4',
        )
      ) {
        const attempt = state.attempts
          .filter((item) => item.caseId === params[2])
          .sort((left, right) => right.number - left.number)[0];
        return rows(
          attempt
            ? [
                {
                  id: attempt.id,
                  project_id: run.projectId,
                  run_id: run.id,
                  case_id: attempt.caseId,
                  task_id: attempt.jobId,
                  attempt_number: attempt.number,
                  status: 'running',
                  context_id: randomUUID(),
                },
              ]
            : [],
        );
      }
      if (sql.includes('SELECT id FROM run_cases')) {
        assert.deepEqual(params.slice(0, 2), [run.projectId, run.id]);
        return rows(
          scopedCases()
            .filter((c) => params[2].includes(c.id))
            .map((c) => ({ id: c.id })),
        );
      }
      if (sql.includes('INSERT INTO run_cases')) {
        const definition = parseContract('CaseDefinition', params[3]);
        state.cases.set(definition.id, definition);
        return rows();
      }
      if (sql.includes('SELECT case_id, max(attempt)')) {
        const ids = new Set(
          [...state.jobs.values()]
            .filter((j) => j.role === 'executor' && j.case_id)
            .map((j) => j.case_id),
        );
        return rows(
          [...ids].map((id) => {
            const jobs = [...state.jobs.values()].filter(
              (j) => j.role === 'executor' && j.case_id === id,
            );
            return {
              case_id: id,
              last_attempt: Math.max(...jobs.map((j) => j.attempt)),
              retries: Math.max(
                0,
                jobs.filter((j) => j.document.summary === 'execute').length - 1,
              ),
            };
          }),
        );
      }
      if (sql.includes('SELECT * FROM jobs')) {
        let jobs = [...state.jobs.values()];
        if (sql.includes('ANY($3::uuid[])'))
          jobs = jobs.filter((j) => params[2].includes(j.case_id));
        if (sql.includes("role IN ('explorer'"))
          jobs = jobs.filter(
            (j) =>
              ['executor', 'explorer', 'reproducer'].includes(j.role) &&
              ['queued', 'running', 'waiting'].includes(j.status),
          );
        return rows(jobs);
      }
      if (sql.includes('INSERT INTO jobs')) {
        const old = [...state.jobs.values()].find(
          (j) => j.unique_key === params[4],
        );
        if (old) return rows();
        const document = parseContract('Task', params[7]);
        const job = {
          id: params[0],
          project_id: params[1],
          run_id: params[2],
          case_id: params[3],
          unique_key: params[4],
          role: params[5],
          status: 'queued',
          attempt: params[6],
          document,
          result: params[8],
          fencing_token: '1',
        };
        state.jobs.set(job.id, job);
        state.enqueued.push(job);
        return rows([{ id: job.id }]);
      }
      if (sql.includes('SELECT id FROM jobs WHERE unique_key'))
        return rows(
          [...state.jobs.values()].filter((j) => j.unique_key === params[0]),
        );
      if (sql.startsWith('UPDATE input_requests i')) return rows();
      if (
        sql.startsWith('SELECT 1 FROM input_requests') &&
        sql.includes("'clarification'")
      )
        return rows(
          state.inputs
            .filter((input) => input.kind === 'clarification')
            .slice(0, 1)
            .map(() => ({})),
        );
      if (sql.includes("UPDATE jobs SET status='waiting'")) {
        const job = state.jobs.get(params[0]);
        job.status = 'waiting';
        Object.assign(job.result, JSON.parse(params[1]));
        return rows();
      }
      if (sql.includes('UPDATE task_leases')) return rows();
      if (sql.includes('SELECT 1 FROM jobs'))
        return rows(
          [...state.jobs.values()]
            .filter((j) => ['queued', 'running'].includes(j.status))
            .map(() => ({})),
        );
      if (sql.includes('SELECT EXISTS (SELECT 1 FROM input_requests i'))
        return rows([
          {
            expired: state.inputs.some(
              (input) =>
                input.status === 'pending' &&
                Date.parse(input.expiresAt) <= Date.now(),
            ),
          },
        ]);
      if (sql.includes('INSERT INTO input_requests')) {
        state.inputs.push(params[3]);
        return rows();
      }
      if (sql.includes('SELECT f.*,a.task_id AS original_task_id'))
        return rows(
          scopedFindings().filter((f) => f.document.status === 'suspected'),
        );
      if (sql.includes('SELECT id,document FROM findings'))
        return rows(scopedFindings());
      if (sql.includes('SELECT document FROM findings'))
        return rows(scopedFindings().map((f) => ({ document: f.document })));
      if (sql.includes('UPDATE findings SET version=version+1,document=$3')) {
        const old = state.findings.get(params[3]);
        const document = parseContract('Finding', params[2]);
        assert.equal(document.version, old.document.version + 1);
        assert.equal(
          document.status,
          old.document.status,
          'merge must not change confirmation status',
        );
        assert.equal(
          document.reproductionRef,
          old.document.reproductionRef,
          'merge must not substitute confirmation provenance',
        );
        assert.ok(!sql.includes('SET status='));
        old.document = document;
        state.updates.push(document);
        return rows();
      }
      if (sql.includes('SELECT e.artifact_id FROM reproduction_evidence'))
        return rows(
          (state.reproductionEvidence.get(params[2]) ?? []).map((id) => ({
            artifact_id: id,
          })),
        );
      if (sql.includes('SELECT id FROM artifacts'))
        return rows(ownedArtifacts(params[2]).map((id) => ({ id })));
      if (sql.includes('INSERT INTO artifact_references')) {
        state.references.push({
          findingId: params[2],
          evidenceRefs: ownedArtifacts(params[3]),
        });
        return rows();
      }
      if (sql.includes('finding_evidence'))
        throw new Error(
          'Merged occurrences must not mutate original confirmation evidence',
        );
      if (sql.includes('SELECT * FROM run_budgets'))
        return rows([structuredClone(state.budget)]);
      if (sql.includes('UPDATE run_budgets SET reserved')) {
        state.budget.reserved = params[1];
        return rows();
      }
      if (
        sql.includes('SELECT r.id FROM runs r') &&
        sql.includes('run_visible(r.project_id,r.id)')
      )
        return rows();
      if (sql.includes("SELECT j.result->>'entryUrl'"))
        return rows([{ url: run.targetUrl }]);
      if (sql.includes('SELECT is_admin() AS allowed'))
        return rows([{ allowed: true }]);
      if (sql.includes('model_profile_circuit_breakers'))
        return rows(sql.includes('AS blocked') ? [{ blocked: false }] : []);
      if (sql.startsWith('UPDATE run_model_outage_waits')) return rows();
      if (sql.includes('INSERT INTO budget_reservations')) return rows();
      throw new Error(`Unhandled fixture query: ${sql}`);
    },
  };
  const coordinator = new Coordinator({
    db: {},
    vault: {},
    serviceActor: { userId: run.creatorId },
  });
  if (options.realTx) {
    // Exercise the real Coordinator.tx error mapping (and a Database-like
    // actor) over the fake client. Database.#transaction rethrows
    // StorageError as-is and maps anything else to an infrastructure error.
    coordinator.db = {
      actor: async (_actor, work) => {
        try {
          return await work(client);
        } catch (error) {
          if (error instanceof StorageError) throw error;
          throw new StorageError('SERVICE_UNAVAILABLE');
        }
      },
    };
  } else {
    coordinator.tx = async (fn) => fn(client);
  }
  coordinator.change = async (
    _client,
    current,
    status,
    phase = current.phase,
  ) => {
    state.changes.push({ status, phase });
    Object.assign(run, { status, phase });
    return run;
  };
  coordinator.pulse = async () => {};
  coordinator.releaseSlots = async () => {};
  const manager = addJob(null, {
    role: 'coordinator',
    stage: 'plan',
    status: 'running',
    result: { sessionRound: 1 },
  });
  coordinator.validateLease = async () => ({ run, job: manager });
  return {
    run,
    state,
    client,
    coordinator,
    agent: coordinator.sessions,
    manager,
    addCase,
    addFinding,
    findingGroup,
    addJob,
    addAttempt,
    currentCase,
  };
}
