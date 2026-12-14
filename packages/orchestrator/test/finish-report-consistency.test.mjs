// Pure Node: the real Coordinator.finish transaction over an SQL-aware fake
// client. The verdict/finding triggers from storage migration 002 are
// simulated with the same rules, so a report shape they reject surfaces as the
// same StorageError('VALIDATION_ERROR') the real database produces.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { parseContract } from '@localqa/contracts';
import { criteriaHash, taskKey } from '@localqa/domain';
import { StorageError } from '@localqa/storage';
import { Coordinator } from '../dist/core.js';

function focusCase({ extraCriteria = 0, sourceKind = 'inferred' } = {}) {
  const projectId = randomUUID();
  const runId = randomUUID();
  const caseId = randomUUID();
  return {
    projectId,
    runId,
    caseId,
    definition: parseContract('CaseDefinition', {
      id: caseId,
      runId,
      projectId,
      version: 1,
      title: '登录表单键盘焦点顺序',
      summary: '验证 Tab 键焦点依次落在账号框、密码框和登录按钮上。',
      preconditions: ['未登录状态打开登录页'],
      outline: ['Navigate http://192.168.114.114/login', '按 Tab 观察焦点'],
      criteria: [
        {
          id: 'focus_order',
          kind: 'semantic',
          description: '按 Tab 后焦点依次落在账号、密码和登录按钮。',
          sourceKind,
          sourceRef: 'session:planner',
        },
        {
          id: 'focus_visible',
          kind: 'semantic',
          description: '获得焦点的控件有可见的焦点样式。',
          sourceKind,
          sourceRef: 'session:planner',
        },
        ...Array.from({ length: extraCriteria }, (_, index) => ({
          id: `extra_${index}`,
          kind: 'semantic',
          description: `第 ${index + 1} 条附加验收标准。`,
          sourceKind,
          sourceRef: 'session:planner',
        })),
      ],
      requiresLogin: false,
    }),
  };
}

/** Real finish transaction; only the SQL client and the lease are fakes. */
function finishFixture({
  role = 'executor',
  extraCriteria = 0,
  sourceKind = 'inferred',
  unknownWrite = false,
  findingWrite = false,
  pendingCaseWrite = false,
  pendingFindingWrite = false,
  readOnly = false,
  linkedRetest = false,
  dedicated = false,
} = {}) {
  const { projectId, runId, caseId, definition } = focusCase({
    extraCriteria,
    sourceKind,
  });
  const taskId = randomUUID();
  const attemptId = randomUUID();
  const artifactId = randomUUID();
  const originalAttemptId = randomUUID();
  const originalContextId = randomUUID();
  const currentContextId = randomUUID();
  const originalArtifactId = randomUUID();
  const findingId = randomUUID();
  if (linkedRetest) definition.retestOf = findingId;
  const relatedTaskId = randomUUID();
  let caseHold = unknownWrite ? 'unknown' : pendingCaseWrite ? 'pending' : null;
  let findingHold = findingWrite
    ? 'unknown'
    : pendingFindingWrite
      ? 'pending'
      : null;
  const run = {
    id: runId,
    projectId,
    targetUrl: 'http://192.168.114.114/login',
    executionMode: 'smoke',
    status: 'running',
    effectiveConfig: {
      actionPolicy:
        !readOnly &&
        (unknownWrite ||
          findingWrite ||
          pendingCaseWrite ||
          pendingFindingWrite ||
          dedicated)
          ? 'approved_workflows'
          : 'non_submitting',
      ...(dedicated
        ? { taskIntent: 'reproduce', retestFindingIds: [findingId] }
        : {}),
      allowedOrigins: ['http://192.168.114.114'],
    },
  };
  const jobDocument = parseContract('Task', {
    id: taskId,
    runId,
    caseId,
    role,
    status: 'running',
    attempt: 1,
    summary: role === 'reproducer' ? 'reproduce' : 'execute',
    elapsedSeconds: 0,
  });
  const job = {
    id: taskId,
    case_id: caseId,
    role,
    status: 'running',
    document: jobDocument,
    result:
      role === 'reproducer'
        ? { stage: 'reproduce', entryUrl: run.targetUrl, findingId }
        : { stage: 'execute', entryUrl: run.targetUrl },
  };
  const proof = {
    taskId,
    fencingToken: 1,
    leaseToken: 'x',
    contextVersion: 1,
  };
  const scope = { projectId, workerId: 'w' };
  const verdicts = [];
  const findings = [];
  const findingEvidence = [];
  const findingUpdates = [];
  const reproductions = [];
  const reproductionEvidence = [];
  const events = [];
  let leaseExpired = false;
  let activeTransactions = 0;
  let leaseValidations = 0;

  const findingDocument = parseContract('Finding', {
    id: findingId,
    runId,
    caseIds: [caseId],
    kind: 'functional',
    status: 'suspected',
    title: definition.title,
    severity: 'medium',
    expected: definition.criteria[0].description,
    actual: '原始尝试看到的实际表现',
    expectedSource: definition.criteria[0].sourceKind,
    reproSteps: definition.outline,
    evidenceRefs: [originalArtifactId],
    reproductionRef: null,
    triageDisposition: 'open',
    version: 1,
  });

  const modelBinding = { profileId: randomUUID(), version: 1 };
  const runDto = parseContract('Run', {
    id: runId,
    projectId,
    creatorId: randomUUID(),
    targetUrl: run.targetUrl,
    status: 'completed',
    phase: 'execute',
    completion: 'complete',
    terminationReason: null,
    contextVersion: 1,
    effectiveConfig: {
      allowedOrigins: [run.targetUrl],
      actionPolicy: 'non_submitting',
      budget: {
        maxCases: 8,
        maxPages: 6,
        maxDepth: 2,
        maxActiveSeconds: 1800,
        maxActionsPerCase: 24,
        maxActions: 120,
        maxModelCalls: 300,
        maxReproductions: 3,
        concurrency: 2,
        maxTotalTokens: 1500000,
      },
      environmentVersion: null,
      authProfileVersion: null,
      knowledgeVersionIds: [],
      models: {
        coordinator: modelBinding,
        explorer: modelBinding,
        executor: modelBinding,
        assertion: modelBinding,
        reproducer: modelBinding,
      },
    },
    budgetUsed: {
      activeSeconds: 0,
      actions: 0,
      modelCalls: 0,
      reproductions: 0,
      totalTokens: 0,
    },
    createdAt: '2026-10-18T06:53:00.000Z',
    updatedAt: '2026-10-18T06:54:00.000Z',
    version: 1,
  });
  const rows = (items = []) => ({ rows: items, rowCount: items.length });
  const client = {
    async query(sql, params = []) {
      if (sql.includes('a.business_write_kind AS kind')) {
        const source = Array.isArray(params[1]);
        assert.deepEqual(
          params.slice(0, source ? 2 : 3),
          source ? [projectId, [findingId]] : [projectId, runId, [caseId]],
        );
        if (!source && dedicated && !linkedRetest)
          assert.deepEqual(
            params[3],
            [],
            'write-only named fallback must not enter the finish query',
          );
        const outcome = source ? findingHold : caseHold;
        return rows(
          outcome
            ? [
                {
                  subject_id: source ? findingId : caseId,
                  outcome,
                  task_id: outcome === 'pending' ? relatedTaskId : taskId,
                  step_id: randomUUID(),
                  seq: source ? 5 : 3,
                  tool_name: 'click',
                  kind: 'save',
                },
              ]
            : [],
        );
      }
      if (sql.includes('SELECT j.* FROM jobs j JOIN task_leases'))
        return rows([
          {
            id: taskId,
            status: 'running',
            document: job.document,
            result: job.result,
          },
        ]);
      if (sql.includes('SELECT document FROM run_sessions')) return rows([]);
      if (sql.includes('SELECT document FROM run_cases'))
        return rows([{ document: definition }]);
      if (sql.includes('LEFT JOIN verdicts'))
        return rows([
          { context_id: originalContextId, verdict_status: 'issue_found' },
        ]);
      if (sql.includes('FROM case_attempts'))
        return rows([
          { id: attemptId, status: 'running', context_id: currentContextId },
        ]);
      if (sql.includes('SELECT id FROM artifacts'))
        return rows([{ id: artifactId }]);
      if (sql.includes('INSERT INTO verdicts')) {
        const verdict = params[4];
        // storage/migrations/002_invariants.sql: guard_verdict().
        if (
          leaseExpired ||
          (verdict.status === 'passed' &&
            !definition.criteria.every((criterion) =>
              verdict.criterionResults.some(
                (result) =>
                  result.criterionId === criterion.id &&
                  result.result === 'passed' &&
                  result.evidenceRefs.includes(artifactId),
              ),
            )) ||
          (verdict.status === 'issue_found' &&
            !verdict.criterionResults.some(
              (result) => result.result === 'failed',
            ))
        ) {
          // 23514 -> mapDatabaseError -> VALIDATION_ERROR.
          throw new StorageError(
            leaseExpired ? 'LEASE_EXPIRED' : 'VALIDATION_ERROR',
          );
        }
        verdicts.push(verdict);
        return rows();
      }
      if (sql.includes('UPDATE case_attempts')) return rows();
      if (sql.includes('SELECT event_seq FROM runs'))
        return rows([{ event_seq: '0' }]);
      if (sql.includes('INSERT INTO run_events')) {
        events.push({ type: params[3], payload: params[4] });
        return rows();
      }
      if (sql.includes('SELECT id,document FROM findings')) return rows([]);
      if (sql.includes('SELECT * FROM findings WHERE id=$1'))
        return rows([
          {
            id: findingId,
            run_id: runId,
            case_id: caseId,
            original_attempt_id: originalAttemptId,
            criteria_hash: criteriaHash(definition),
            status: findingDocument.status,
            document: findingDocument,
          },
        ]);
      if (sql.includes('SELECT artifact_id FROM finding_evidence'))
        return rows([{ artifact_id: originalArtifactId }]);
      if (sql.includes('INSERT INTO findings')) {
        findings.push(params[8]);
        return rows();
      }
      if (sql.includes('INSERT INTO finding_evidence')) {
        findingEvidence.push({ findingId: params[1], artifactId: params[2] });
        return rows();
      }
      if (sql.includes('INSERT INTO reproductions')) {
        const reproduction = params[8];
        // storage/migrations/002_invariants.sql: guard_reproduction().
        if (
          reproduction.outcome === 'reproduced' &&
          !verdicts.some(
            (verdict) =>
              verdict.attemptId === attemptId &&
              verdict.status === 'issue_found',
          )
        )
          throw new StorageError('VALIDATION_ERROR');
        reproductions.push(reproduction);
        return rows();
      }
      if (sql.includes('INSERT INTO reproduction_evidence')) {
        reproductionEvidence.push({
          reproductionId: params[1],
          artifactId: params[2],
        });
        return rows();
      }
      if (sql.includes('UPDATE findings SET status=$2')) {
        findingUpdates.push({
          status: params[1],
          reproductionId: params[2],
          document: params[3],
        });
        return rows();
      }
      if (sql.includes('SELECT is_admin() AS allowed'))
        return rows([{ allowed: true }]);
      if (sql.includes("outcome='pending'")) return { rows: [], rowCount: 0 };
      if (sql.includes('SELECT rb.active_sample'))
        return rows([
          {
            active_sample: null,
            milliseconds: String(Date.now()),
            active: true,
          },
        ]);
      if (sql.includes('SELECT redacted_summary FROM audit_log'))
        return rows([]);
      if (sql.includes('SELECT extract(epoch FROM clock_timestamp())'))
        return rows([{ milliseconds: String(Date.now()) }]);
      if (sql.includes('SELECT 1 FROM jobs WHERE'))
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      if (sql.includes('UPDATE run_budgets SET')) return rows();
      if (sql.includes('INSERT INTO audit_log')) return rows();
      if (sql.includes('UPDATE budget_reservations')) return rows();
      if (sql.includes('SELECT id FROM auth_execution_sessions'))
        return rows([]);
      if (sql.includes('SELECT id FROM auth_import_grants')) return rows([]);
      if (sql.includes('UPDATE auth_execution_sessions')) return rows();
      if (sql.includes('UPDATE auth_profile_run_locks')) return rows();
      if (sql.includes('UPDATE run_model_outage_waits')) return rows();
      if (sql.includes("UPDATE jobs SET status='succeeded'")) {
        job.result = params[1];
        return rows([{ started_at: new Date(), finished_at: new Date() }]);
      }
      if (sql.includes('UPDATE task_leases SET released_at')) return rows();
      if (
        sql.includes(
          "SELECT CASE WHEN is_admin() THEN 'admin' ELSE project_role(id) END AS role FROM projects",
        )
      )
        return rows([{ role: 'admin' }]);
      if (sql.includes('SELECT jsonb_build_object'))
        return rows([{ dto: runDto }]);
      if (sql.includes('SELECT * FROM jobs WHERE project_id'))
        return rows([job]);
      // No model breaker is open in this fixture.
      if (sql.includes('FROM model_profile_circuit_breakers'))
        return rows([{ active: false }]);
      throw new Error(`Unhandled fixture query: ${sql.slice(0, 160)}`);
    },
  };
  const coordinator = new Coordinator({
    db: {
      actor: async (_actor, work) => {
        activeTransactions++;
        try {
          return await work(client);
        } catch (error) {
          // Database.#transaction: StorageError passes, anything else becomes
          // an infrastructure error.
          if (error instanceof StorageError) throw error;
          throw new StorageError('SERVICE_UNAVAILABLE', error.message);
        } finally {
          activeTransactions--;
        }
      },
    },
    vault: {},
    serviceActor: { userId: randomUUID() },
  });
  coordinator.validateLease = async () => {
    leaseValidations++;
    return { run, job };
  };
  coordinator.sessions.advance = async () => true;

  const report = ({ status, focusVisible, bug, long = false }) => ({
    reportVersion: 2,
    status,
    blockerType: status === 'blocked' ? 'platform' : null,
    blockedStep: status === 'blocked' ? 'focus_visible' : null,
    blockerEvidence: status === 'blocked' ? '截图证据无法辨识焦点边框' : null,
    summary: long ? '长摘要'.repeat(400) : '执行代理的摘要',
    verified: long ? ['已确认'.repeat(300)] : ['首页可见'],
    gaps: long ? ['缺口'.repeat(500)] : ['焦点样式未确认'],
    unattemptedSteps: [],
    criteria: [
      {
        criterionId: 'focus_order',
        result: 'passed',
        reason: long ? '顺序正确'.repeat(200) : '焦点顺序正确',
      },
      {
        criterionId: 'focus_visible',
        result: focusVisible,
        reason: long ? '看不清'.repeat(300) : '焦点样式需要看图确认',
      },
    ],
    bug,
  });
  const resultsFor = (modelReport) =>
    definition.criteria.map((criterion) => {
      const judged = modelReport.criteria.find(
        (entry) => entry.criterionId === criterion.id,
      );
      return {
        criterionId: criterion.id,
        result: judged?.result ?? 'unknown',
        reason: judged?.reason || '执行代理没有单独说明这一条',
        evidenceRefs: [artifactId],
      };
    });

  return {
    scope,
    proof,
    definition,
    artifactId,
    report,
    resultsFor,
    verdicts,
    findings,
    findingEvidence,
    findingUpdates,
    reproductions,
    reproductionEvidence,
    events,
    findingId,
    expireLease: () => {
      leaseExpired = true;
    },
    finish: (modelReport) =>
      coordinator.finish(
        scope,
        proof,
        {
          stage: role === 'reproducer' ? 'reproduce' : 'execute',
          oracle: 'agent_report',
          agentReport: modelReport,
        },
        resultsFor(modelReport),
      ),
    coordinator,
    client,
    job,
    runDto,
    findingDocument,
    run,
    activeTransactions: () => activeTransactions,
    leaseValidations: () => leaseValidations,
    setHold(outcome) {
      if (role === 'reproducer') findingHold = outcome;
      else caseHold = outcome;
    },
  };
}

test('finish keeps server-owned prompt attribution alongside continuation results', async () => {
  for (const [role, version, attempts] of [
    ['executor', 'mo.50', 0],
    ['executor', ['mo.49', 'mo.50'], 2],
    ['reproducer', 'mo.50', 0],
    ['executor', undefined, 0],
  ]) {
    const f = finishFixture({ role });
    if (version) f.job.result.promptVersion = version;
    const agentReport = f.report({
      status: 'passed',
      focusVisible: 'passed',
      bug: null,
    });
    await f.coordinator.finish(
      f.scope,
      f.proof,
      {
        stage: f.job.result.stage,
        oracle: 'agent_report',
        agentReport,
        promptVersion: 'worker-supplied',
        ...(attempts ? { agentContinuation: { attempts } } : {}),
      },
      f.resultsFor(agentReport),
    );
    assert.deepEqual(f.job.result.promptVersion, version);
    assert.equal(f.job.result.agentContinuation?.attempts ?? 0, attempts);
  }
});

async function lateHeldReproductionFinish(mode) {
  const f = finishFixture({ role: 'reproducer' });
  const { client, job, runDto, findingId } = f;
  const { id: runId, projectId } = runDto;
  const now = new Date('2026-10-18T06:54:00.000Z');
  Object.assign(runDto, { status: 'running', phase: 'reproduce' });
  Object.assign(job, {
    project_id: projectId,
    run_id: runId,
    fencing_token: 1,
    unique_key: taskKey(runId, 'reproducer', `reproduce:${findingId}`, 1),
  });
  Object.assign(f.run, runDto);
  const ownSave = mode === 'completed save';
  if (ownSave) runDto.effectiveConfig.actionPolicy = 'approved_workflows';
  let hold = 'pending';
  let abandoned;
  let budgetReads = 0;
  const receipts = [];
  const scheduled = [];
  const advanceStates = [];
  let foreignJob;
  const peerTask = randomUUID();
  const query = client.query.bind(client);
  const rows = (items = []) => ({ rows: items, rowCount: items.length });
  client.query = (sql, params = []) => {
    if (
      sql.includes('FROM action_intents') &&
      sql.includes("outcome='succeeded'")
    ) {
      assert.deepEqual(params, [projectId, runId, job.id]);
      return rows(ownSave ? [{ n: 1 }] : []);
    }
    // There is no hold at the pre-verdict decision check. The exact peer
    // becomes pending after the verdict write, while retry admission runs.
    if (
      !ownSave &&
      sql.includes('a.business_write_kind AS kind') &&
      Array.isArray(params[1]) &&
      f.verdicts.length
    ) {
      assert.deepEqual(params.slice(0, 2), [projectId, [findingId]]);
      return rows([
        {
          subject_id: findingId,
          outcome: hold,
          task_id: peerTask,
          step_id: randomUUID(),
          seq: 1,
          tool_name: 'click',
          kind: 'save',
        },
      ]);
    }
    if (sql === 'SELECT clock_timestamp() AS now') return rows([{ now }]);
    if (sql.includes('SELECT f.*,a.task_id AS original_task_id')) {
      assert.deepEqual(params, [projectId, runId]);
      const document = f.findingUpdates.at(-1)?.document ?? f.findingDocument;
      return document.status === 'suspected' && !abandoned
        ? rows([{ id: findingId, case_id: job.case_id, document }])
        : rows();
    }
    if (sql.includes('SELECT * FROM run_budgets')) {
      budgetReads++;
      return rows([
        {
          limits: runDto.effectiveConfig.budget,
          used: runDto.budgetUsed,
          reserved: {},
        },
      ]);
    }
    if (sql.includes('UPDATE run_budgets SET reserved'))
      assert.fail('the held or unknown retry must never reserve budget');
    if (sql.includes('SELECT * FROM jobs') && sql.includes('id<>$4'))
      return rows(foreignJob ? [foreignJob] : []);
    if (sql.startsWith('SELECT * FROM jobs WHERE project_id') && foreignJob)
      return rows([job, foreignJob]);
    if (sql.startsWith('SELECT c.id,v.document'))
      return rows([{ id: job.case_id, status: 'inconclusive', started: true }]);
    if (sql.startsWith('UPDATE runs SET status=')) {
      assert.deepEqual(params.slice(0, 2), [projectId, runId]);
      const [, , status, phase, terminationReason, completion] = params;
      Object.assign(runDto, { status, phase, terminationReason, completion });
      return rows();
    }
    if (sql.startsWith("UPDATE jobs SET status='succeeded'")) {
      assert.equal(params[0], job.id);
      assert.equal(job.status, 'running', 'terminal jobs cannot be rewritten');
      Object.assign(job, {
        status: 'succeeded',
        finished_at: now,
        result: params[1],
        result_hash: params[2],
      });
      return rows([{ started_at: now, finished_at: now }]);
    }
    if (
      sql.includes('SELECT id,document FROM findings') &&
      sql.includes("status='suspected'")
    ) {
      assert.deepEqual(params, [projectId, runId, findingId, job.case_id]);
      return abandoned
        ? rows()
        : rows([{ id: findingId, document: f.findingUpdates.at(-1).document }]);
    }
    if (sql.includes("UPDATE findings SET status='blocked'")) {
      assert.equal(params[0], findingId);
      assert.equal(abandoned, undefined);
      abandoned = params[1];
      return rows();
    }
    if (sql.includes("'reproduction.scheduling'")) {
      assert.deepEqual(params.slice(0, 2), [projectId, runId]);
      if (sql.includes('INSERT INTO audit_log')) {
        receipts.push(params[2]);
        return rows();
      }
      return rows(receipts.map((redacted_summary) => ({ redacted_summary })));
    }
    if (
      sql.startsWith('SELECT r.id FROM runs r') ||
      sql.startsWith('SELECT id FROM runs WHERE')
    )
      return rows([{ id: runId }]);
    if (
      sql.startsWith(
        'SELECT event_seq,version,status,phase,termination_reason FROM runs',
      )
    )
      return rows([
        {
          event_seq: String(f.events.length),
          version: runDto.version,
          status: runDto.status,
          phase: runDto.phase,
          termination_reason: runDto.terminationReason,
        },
      ]);
    if (sql.startsWith('SELECT event_seq,version FROM runs'))
      return rows([
        { event_seq: String(f.events.length), version: runDto.version },
      ]);
    if (sql.startsWith('SELECT r.event_seq,r.version,r.context_version'))
      return rows([
        {
          event_seq: String(f.events.length),
          version: runDto.version,
          context_version: runDto.contextVersion,
          status: runDto.status,
          phase: runDto.phase,
          termination_reason: runDto.terminationReason,
          effective_config: runDto.effectiveConfig,
          budget_used: runDto.budgetUsed,
        },
      ]);
    if (
      sql.startsWith(
        'SELECT r.context_version,r.status,r.phase,r.completion,r.version',
      )
    )
      return rows([
        {
          context_version: runDto.contextVersion,
          status: runDto.status,
          phase: runDto.phase,
          completion: runDto.completion,
          version: runDto.version,
          termination_reason: runDto.terminationReason,
          budget_used: runDto.budgetUsed,
          event_seq: String(f.events.length),
        },
      ]);
    if (
      sql.startsWith(
        'SELECT id FROM runs WHERE project_id=$1 AND id=$2 FOR UPDATE',
      )
    )
      return rows([{ id: runId }]);
    if (
      sql.includes('id <> ALL') ||
      sql.includes('FROM input_requests i') ||
      sql.startsWith('SELECT j.* FROM jobs j WHERE') ||
      sql.startsWith('UPDATE steps s') ||
      sql.startsWith('UPDATE model_requests m')
    )
      return rows();
    if (sql.includes('INSERT INTO jobs')) {
      assert.equal(params[5], 'finalizer');
      scheduled.push(params[7]);
      return rows([{ id: params[0] }]);
    }
    return query(sql, params);
  };
  // The SQLite suite exercises actual SessionAgent.advance. Here drive its
  // finalizer entry point to assert the finish gate, without fake job status.
  f.coordinator.sessions.advance = async (sql, current, jobs) => {
    advanceStates.push(jobs[0].status);
    if (!scheduled.length)
      await f.coordinator.enqueue(
        sql,
        current,
        'finalizer',
        'finalize',
        'fixture',
        null,
      );
    return true;
  };
  const modelReport = f.report({
    status: 'blocked',
    focusVisible: 'not_evaluated',
    bug: null,
  });
  await f.coordinator.finish(
    f.scope,
    f.proof,
    {
      stage: 'reproduce',
      oracle: 'agent_report',
      agentReport: modelReport,
      failure: { code: 'MODEL_TIMEOUT', detail: 'timeout: synthetic detail' },
    },
    f.resultsFor(modelReport),
    'MODEL_TIMEOUT',
  );
  const [initial] = f.findingUpdates;
  assert.equal(initial.reproductionId, f.reproductions[0].id);
  assert.equal(f.reproductions[0].outcome, 'blocked');
  assert.equal(job.status, 'succeeded');
  assert.equal(job.result.failure.code, 'MODEL_TIMEOUT');
  if (ownSave) {
    assert.equal(initial.status, 'blocked');
    assert.match(initial.document.actual, /MODEL_TIMEOUT/);
    assert.deepEqual(receipts, []);
    await f.coordinator.tick(projectId);
    assert.equal(scheduled.length, 1);
    return;
  }
  assert.equal(initial.status, 'suspected');
  assert.deepEqual(
    advanceStates,
    ['succeeded'],
    'the scheduler reads the real state',
  );
  assert.equal(
    scheduled.length,
    0,
    'own finish must not publish over a pending retry',
  );
  assert.ok(
    budgetReads > 0,
    'a wait requires capacity, but does not charge it',
  );
  const terminal = structuredClone(job);
  if (mode === 'cancel') runDto.status = 'cancelling';
  else if (mode === 'budget')
    runDto.budgetUsed.activeSeconds =
      runDto.effectiveConfig.budget.maxActiveSeconds;
  else hold = 'unknown';
  if (mode === 'foreign summary') {
    // A compatibility completion can write result.findingId, but it cannot
    // make a different case and reproduction key part of this source.
    const otherFinding = randomUUID();
    foreignJob = {
      ...job,
      id: randomUUID(),
      case_id: randomUUID(),
      unique_key: taskKey(runId, 'reproducer', `reproduce:${otherFinding}`, 1),
      result: {
        ...job.result,
        failure: {
          code: 'WORKER_FAILURE',
          detail: 'fixture-unrelated'.repeat(400),
        },
      },
    };
  }
  await f.coordinator.tick(projectId);
  assert.equal(abandoned.status, 'blocked');
  assert.equal(abandoned.reproductionRef, initial.reproductionId);
  if (mode === 'cancel' || mode === 'budget') {
    assert.match(abandoned.actual, /MODEL_TIMEOUT[\s\S]*未满足复现重试条件/u);
    const blocked = f.events.findIndex(
      ({ type, payload }) =>
        type === 'finding.updated' && payload.status === 'blocked',
    );
    assert.ok(
      blocked >= 0 &&
        blocked < f.events.findIndex(({ type }) => type === 'report.ready'),
    );
    assert.equal(
      runDto.terminationReason,
      mode === 'cancel' ? 'user_cancel' : 'budget_limit',
    );
    assert.equal(runDto.status, mode === 'cancel' ? 'cancelled' : 'completed');
    assert.equal(scheduled.length, 0);
  } else {
    assert.match(abandoned.actual, /MODEL_TIMEOUT[\s\S]*写操作结果未知/u);
    assert.doesNotMatch(abandoned.actual, /fixture-unrelated|WORKER_FAILURE/u);
    assert.equal(scheduled.length, 1);
  }
  assert.equal(receipts.filter(({ closed }) => closed).length, 1);
  assert.deepEqual(job, terminal, 'abandonment must not rewrite the source');
}

test('P76: a report timeout after a successful save closes the reproduction without a retry receipt', () =>
  lateHeldReproductionFinish('completed save'));

test('#10: a blocked reproduction finish preserves its evidence while a late write hold defers retry', () =>
  lateHeldReproductionFinish('unknown'));
for (const mode of ['cancel', 'budget', 'foreign summary'])
  test(`#10 extra: disposing of a blocked reproduction retry after ${mode}`, () =>
    lateHeldReproductionFinish(mode));

test('issue_found without a failed criterion or a bug is recorded inconclusive', async () => {
  const fixture = finishFixture();
  const modelReport = fixture.report({
    status: 'issue_found',
    focusVisible: 'unknown',
    bug: null,
  });
  // The verdict guard would reject this shape with VALIDATION_ERROR; the
  // finish must keep the report and record what it actually says.
  await fixture.finish(modelReport);
  assert.equal(fixture.verdicts.length, 1);
  const verdict = fixture.verdicts[0];
  assert.equal(verdict.status, 'inconclusive');
  assert.equal(verdict.reasonCode, 'AGENT_INCONCLUSIVE');
  assert.ok(
    verdict.gaps.some((gap) => gap.includes('issue_found')),
    'the correction is explained in gaps',
  );
  assert.deepEqual(
    verdict.criterionResults.map((entry) => [entry.criterionId, entry.result]),
    [
      ['focus_order', 'passed'],
      ['focus_visible', 'unknown'],
    ],
  );
  assert.equal(fixture.findings.length, 0, 'no finding without a named bug');
  const caseResult = fixture.events.find(
    (event) => event.type === 'case.result',
  );
  assert.equal(caseResult.payload.outcome, 'inconclusive');
});

test('an issue reported outside the criteria keeps issue_found and creates a finding', async () => {
  const fixture = finishFixture();
  await fixture.finish(
    fixture.report({
      status: 'issue_found',
      focusVisible: 'unknown',
      bug: { title: '焦点样式不可见', expected: '', actual: '' },
    }),
  );
  const verdict = fixture.verdicts[0];
  assert.equal(verdict.status, 'issue_found');
  assert.equal(verdict.reasonCode, 'AGENT_ISSUE_FOUND');
  // The agent's own results stay untouched; a synthetic failed criterion
  // satisfies the guard without inventing a failure for focus_visible.
  assert.deepEqual(
    verdict.criterionResults
      .slice(0, 2)
      .map((entry) => [entry.criterionId, entry.result]),
    [
      ['focus_order', 'passed'],
      ['focus_visible', 'unknown'],
    ],
  );
  const synthetic = verdict.criterionResults.find(
    (entry) => entry.criterionId === 'agent_reported_issue',
  );
  assert.equal(synthetic.result, 'failed');
  assert.ok(synthetic.reason.includes('焦点样式不可见'));
  assert.equal(fixture.findings.length, 1);
  const finding = fixture.findings[0];
  assert.equal(finding.title, '焦点样式不可见');
  // No listed criterion failed: the finding falls back to the first criterion.
  assert.equal(finding.expected, fixture.definition.criteria[0].description);
  assert.ok(finding.actual.includes('执行代理的摘要'));
  assert.deepEqual(fixture.findingEvidence, [
    { findingId: finding.id, artifactId: fixture.artifactId },
  ]);
});

test('an authoritative uncertain write prevents an otherwise passing case verdict', async () => {
  const f = finishFixture({ unknownWrite: true });
  await f.finish(
    f.report({ status: 'passed', focusVisible: 'passed', bug: null }),
  );
  const [verdict] = f.verdicts;
  assert.equal(verdict.status, 'blocked');
  assert.equal(verdict.reasonCode, 'ACTION_OUTCOME_UNKNOWN');
  assert.match(verdict.summary, /写操作结果未知，需人工核对.*第 3 步.*保存/);
  assert.deepEqual(verdict.gaps, [verdict.summary]);
  assert.ok(
    verdict.criterionResults.every((item) => item.result === 'not_evaluated'),
  );
  assert.equal(
    f.events.find((event) => event.type === 'case.result').payload.outcome,
    'blocked',
  );
  assert.equal(f.findings.length, 0);
});

test('a reproduction cannot report not-reproduced when a merged Finding case has an unknown write', async () => {
  const f = finishFixture({ role: 'reproducer', findingWrite: true });
  await f.finish(
    f.report({ status: 'passed', focusVisible: 'passed', bug: null }),
  );
  assert.equal(f.verdicts[0].status, 'blocked');
  assert.match(f.verdicts[0].summary, /写操作结果未知，需人工核对.*第 5 步/);
  assert.equal(f.reproductions[0].outcome, 'blocked');
  assert.equal(f.findingUpdates[0].status, 'blocked');
});

function finishClock(t) {
  const epoch = 100_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: epoch });
  t.mock.method(performance, 'now', () => Date.now() - epoch);
  return {
    now: () => Date.now() - epoch,
    async step(ms = 250) {
      t.mock.timers.tick(ms);
      await new Promise(setImmediate);
    },
  };
}

for (const role of ['executor', 'reproducer']) {
  test(`${role} waits outside its transaction for related pending to settle`, async (t) => {
    const clock = finishClock(t);
    const f = finishFixture(
      role === 'reproducer'
        ? { role, pendingFindingWrite: true }
        : { role, pendingCaseWrite: true },
    );
    const finishing = f.finish(
      f.report({ status: 'passed', focusVisible: 'passed', bug: null }),
    );
    await new Promise(setImmediate);
    assert.equal(f.verdicts.length, 0);
    assert.equal(
      f.activeTransactions(),
      0,
      'the related task can acquire its own transaction/run lock',
    );
    assert.equal(f.leaseValidations(), 1);
    await clock.step();
    assert.equal(f.verdicts.length, 0);
    assert.equal(f.activeTransactions(), 0);
    f.setHold(null);
    await clock.step();
    await finishing;
    assert.equal(clock.now(), 500);
    assert.equal(f.verdicts[0].status, 'passed');
    assert.ok(
      f.leaseValidations() >= 3,
      'each poll revalidates the current fence',
    );
    if (role === 'reproducer') {
      assert.equal(f.reproductions[0].outcome, 'not_reproduced');
      assert.equal(f.findingUpdates[0].status, 'unconfirmed');
    }
  });

  test(`${role} cannot publish a definite conclusion after the related pending wait expires`, async (t) => {
    const clock = finishClock(t);
    const f = finishFixture(
      role === 'reproducer'
        ? { role, pendingFindingWrite: true }
        : { role, pendingCaseWrite: true },
    );
    const finishing = f.finish(
      f.report({ status: 'passed', focusVisible: 'passed', bug: null }),
    );
    await new Promise(setImmediate);
    for (let i = 0; i < 60; i++) {
      assert.equal(
        f.activeTransactions(),
        0,
        'no transaction held during the delay',
      );
      assert.equal(f.verdicts.length, 0, 'not published before the deadline');
      await clock.step();
    }
    await finishing;
    assert.equal(clock.now(), 15_000);
    const [verdict] = f.verdicts;
    assert.equal(verdict.status, 'inconclusive');
    assert.equal(verdict.reasonCode, 'ACTION_WRITE_PENDING');
    assert.match(verdict.summary, /尚未结算.*没有结论/);
    assert.ok(!verdict.summary.includes('需人工核对'));
    assert.ok(
      verdict.criterionResults.every((item) => item.result === 'not_evaluated'),
    );
    assert.deepEqual(verdict.verified, []);
    assert.equal(
      f.events.find((event) => event.type === 'case.result').payload.outcome,
      'inconclusive',
    );
    if (role === 'reproducer') {
      assert.equal(f.reproductions[0].outcome, 'blocked');
      assert.match(f.reproductions[0].summary, /ACTION_WRITE_PENDING/);
      assert.equal(f.findingUpdates[0].status, 'blocked');
    }
  });
}

test('a read-only retest cannot publish a pass while its exact linked peer is pending', async (t) => {
  const clock = finishClock(t);
  const f = finishFixture({
    readOnly: true,
    linkedRetest: true,
    pendingCaseWrite: true,
  });
  const finishing = f.finish(
    f.report({ status: 'passed', focusVisible: 'passed', bug: null }),
  );
  await new Promise(setImmediate);
  assert.equal(f.verdicts.length, 0);
  await clock.step(15_000);
  await finishing;
  assert.equal(f.verdicts[0].status, 'inconclusive');
  assert.equal(f.verdicts[0].reasonCode, 'ACTION_WRITE_PENDING');
});

test('an unlinked technical case in a dedicated retest keeps its actual passed result', async () => {
  const f = finishFixture({ dedicated: true });
  await f.finish(
    f.report({ status: 'passed', focusVisible: 'passed', bug: null }),
  );
  assert.equal(f.verdicts[0].status, 'passed');
  assert.equal(f.verdicts[0].reasonCode, 'AGENT_VERIFIED');
});

test('a pending source that becomes unknown ends the wait with the authoritative blocked result', async (t) => {
  const clock = finishClock(t);
  const f = finishFixture({ role: 'reproducer', pendingFindingWrite: true });
  const finishing = f.finish(
    f.report({ status: 'passed', focusVisible: 'passed', bug: null }),
  );
  await new Promise(setImmediate);
  assert.equal(f.verdicts.length, 0);
  f.setHold('unknown');
  await clock.step();
  await finishing;
  assert.equal(clock.now(), 250);
  assert.equal(f.verdicts[0].reasonCode, 'ACTION_OUTCOME_UNKNOWN');
  assert.equal(f.verdicts[0].status, 'blocked');
  assert.equal(f.reproductions[0].outcome, 'blocked');
});

test('passed with an unverified criterion is recorded inconclusive', async () => {
  const fixture = finishFixture();
  await fixture.finish(
    fixture.report({ status: 'passed', focusVisible: 'unknown', bug: null }),
  );
  const verdict = fixture.verdicts[0];
  assert.equal(verdict.status, 'inconclusive');
  assert.equal(verdict.reasonCode, 'AGENT_INCONCLUSIVE');
  const gap = verdict.gaps.find((entry) => entry.includes('passed'));
  assert.ok(gap.includes('focus_visible'));
  assert.ok(gap.includes('未能判定'));
  assert.equal(fixture.findings.length, 0);
});

test('passed with a failed criterion is recorded inconclusive as contradictory', async () => {
  const fixture = finishFixture();
  await fixture.finish(
    fixture.report({ status: 'passed', focusVisible: 'failed', bug: null }),
  );
  const verdict = fixture.verdicts[0];
  assert.equal(verdict.status, 'inconclusive');
  assert.equal(verdict.reasonCode, 'AGENT_INCONCLUSIVE');
  const gap = verdict.gaps.find((entry) => entry.includes('passed'));
  assert.ok(gap.includes('focus_visible 判为 failed'));
  assert.ok(gap.includes('自相矛盾'));
  assert.equal(fixture.findings.length, 0);
});

test('a 20-criterion report cannot take the synthetic result and fails the first unverified criterion', async () => {
  const fixture = finishFixture({ extraCriteria: 18 });
  assert.equal(fixture.definition.criteria.length, 20);
  await fixture.finish(
    fixture.report({
      status: 'issue_found',
      focusVisible: 'unknown',
      bug: { title: '焦点样式不可见', expected: '', actual: '' },
    }),
  );
  const verdict = fixture.verdicts[0];
  assert.equal(verdict.status, 'issue_found');
  assert.equal(verdict.criterionResults.length, 20);
  assert.equal(
    verdict.criterionResults.some(
      (entry) => entry.criterionId === 'agent_reported_issue',
    ),
    false,
  );
  const failed = verdict.criterionResults.find(
    (entry) => entry.result === 'failed',
  );
  assert.equal(failed.criterionId, 'focus_visible');
  assert.ok(failed.reason.includes('焦点样式不可见'));
  assert.equal(fixture.findings.length, 1);
});

test('a reproducer that reports an issue outside the criteria keeps issue_found and writes a reproduction', async () => {
  const fixture = finishFixture({
    role: 'reproducer',
    sourceKind: 'user_spec',
  });
  await fixture.finish(
    fixture.report({
      status: 'issue_found',
      focusVisible: 'unknown',
      bug: {
        title: '焦点样式不可见',
        expected: '有焦点轮廓',
        actual: '看不到',
      },
    }),
  );
  const verdict = fixture.verdicts[0];
  assert.equal(verdict.status, 'issue_found');
  assert.ok(
    verdict.criterionResults.some(
      (entry) =>
        entry.criterionId === 'agent_reported_issue' &&
        entry.result === 'failed',
    ),
  );
  assert.equal(fixture.reproductions.length, 1);
  const reproduction = fixture.reproductions[0];
  assert.equal(reproduction.outcome, 'reproduced');
  assert.equal(reproduction.findingId, fixture.findingId);
  assert.deepEqual(fixture.reproductionEvidence, [
    { reproductionId: reproduction.id, artifactId: fixture.artifactId },
  ]);
  assert.equal(fixture.findingUpdates.length, 1);
  assert.equal(fixture.findingUpdates[0].status, 'confirmed');
  assert.equal(fixture.findingUpdates[0].reproductionId, reproduction.id);
});

test('a passed report with every criterion verified stays passed', async () => {
  const fixture = finishFixture();
  await fixture.finish(
    fixture.report({ status: 'passed', focusVisible: 'passed', bug: null }),
  );
  assert.equal(fixture.verdicts[0].status, 'passed');
  assert.equal(fixture.verdicts[0].reasonCode, 'AGENT_VERIFIED');
  assert.equal(fixture.findings.length, 0);
});

test('issue_found with a failed criterion creates a finding from the summary fallbacks', async () => {
  const fixture = finishFixture();
  await fixture.finish(
    fixture.report({
      status: 'issue_found',
      focusVisible: 'failed',
      bug: null,
      long: true,
    }),
  );
  const verdict = fixture.verdicts[0];
  assert.equal(verdict.status, 'issue_found');
  assert.equal(verdict.reasonCode, 'AGENT_ISSUE_FOUND');
  assert.equal(fixture.findings.length, 1);
  const finding = fixture.findings[0];
  assert.equal(finding.title, fixture.definition.title);
  assert.equal(finding.expected, fixture.definition.criteria[1].description);
  assert.ok(finding.actual.includes('长摘要'));
  assert.equal(finding.expectedSource, 'inferred');
  assert.equal(finding.status, 'suspected');
  assert.deepEqual(finding.caseIds, [fixture.definition.id]);
  assert.ok(finding.reproSteps.length > 0);
  assert.deepEqual(fixture.findingEvidence, [
    { findingId: finding.id, artifactId: fixture.artifactId },
  ]);
});

test('a bug with only a title is completed from the failed criterion', async () => {
  const fixture = finishFixture();
  await fixture.finish(
    fixture.report({
      status: 'issue_found',
      focusVisible: 'failed',
      bug: { title: '焦点样式不可见', expected: '', actual: '' },
    }),
  );
  const finding = fixture.findings[0];
  assert.equal(finding.title, '焦点样式不可见');
  assert.equal(finding.expected, fixture.definition.criteria[1].description);
  assert.ok(finding.actual.length > 0);
});

test('a complete bug is kept as written', async () => {
  const fixture = finishFixture();
  await fixture.finish(
    fixture.report({
      status: 'issue_found',
      focusVisible: 'failed',
      bug: {
        title: '焦点样式不可见',
        expected: '有焦点轮廓',
        actual: '看不到',
      },
    }),
  );
  const finding = fixture.findings[0];
  assert.equal(finding.title, '焦点样式不可见');
  assert.equal(finding.expected, '有焦点轮廓');
  assert.equal(finding.actual, '看不到');
});

test('a blocked report keeps its status, gaps, and classified reason', async () => {
  const fixture = finishFixture();
  await fixture.finish(
    fixture.report({ status: 'blocked', focusVisible: 'unknown', bug: null }),
  );
  const verdict = fixture.verdicts[0];
  assert.equal(verdict.status, 'blocked');
  assert.equal(verdict.reasonCode, 'PLATFORM_LIMITATION');
  assert.ok(verdict.gaps.includes('焦点样式未确认'));
  assert.ok(
    verdict.gaps.some((gap) => gap.includes('截图证据无法辨识焦点边框')),
  );
  assert.equal(fixture.findings.length, 0);
});

test('a blocked report whose step does not identify a frozen unfinished criterion downgrades', async () => {
  const fixture = finishFixture();
  await fixture.finish({
    ...fixture.report({
      status: 'blocked',
      focusVisible: 'unknown',
      bug: null,
    }),
    // This report marks focus_order as passed.
    blockedStep: 'focus_order',
  });
  const verdict = fixture.verdicts[0];
  assert.equal(verdict.status, 'inconclusive');
  assert.equal(verdict.reasonCode, 'PLATFORM_LIMITATION');
  assert.ok(verdict.gaps.some((gap) => /与冻结验收项对应/.test(gap)));
  assert.equal(fixture.findings.length, 0);
});

test('a lease-level failure from the verdict guard is never swallowed', async () => {
  const fixture = finishFixture();
  fixture.expireLease();
  await assert.rejects(
    fixture.finish(
      fixture.report({ status: 'blocked', focusVisible: 'unknown', bug: null }),
    ),
    (error) => error.code === 'LEASE_EXPIRED',
  );
  assert.equal(fixture.verdicts.length, 0);
});

test('the tx rewrite diagnostic records the original DomainError code', async () => {
  const fixture = finishFixture();
  const warnings = [];
  const original = console.warn;
  console.warn = (line) => warnings.push(String(line));
  try {
    await assert.rejects(
      fixture.coordinator.tx(async () => {
        const { DomainError } = await import('@localqa/domain');
        throw new DomainError('SOMETHING_UNEXPECTED');
      }),
      (error) => error.code === 'VALIDATION_ERROR',
    );
  } finally {
    console.warn = original;
  }
  const rewritten = warnings
    .map((line) => JSON.parse(line))
    .find((entry) => entry.event === 'coordinator.tx.rewritten');
  assert.ok(rewritten, 'the rewrite is logged');
  assert.equal(rewritten.from, 'SOMETHING_UNEXPECTED');
  assert.equal(rewritten.to, 'VALIDATION_ERROR');
});
