// P7 worker_failure recovery & retention integration tests against a disposable
// PostgreSQL 18 instance only (triggers guard_run, version_guard, verdict_guard,
// final_valid_verdicts view, action_intents ledger, and forced RLS enabled).
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import {
  AccountsRepository,
  Database,
  ModelRepository,
  ProjectRepository,
  SecretVault,
  hashPayload,
  migrate,
  runDTO,
} from '@localqa/storage';
import { DEFAULT_LIMITS } from '@localqa/domain';
import {
  ArtifactStore,
  Coordinator,
  PLAN_ATTEMPT_LIMIT,
  RuntimeClient,
} from '../dist/index.js';

const pg = createRequire(
  new URL('../../storage/package.json', import.meta.url),
)('pg');

const connection =
  process.env.LOCALQA_TEST_DATABASE_URL || process.env.DATABASE_URL;
const uri = connection ? new URL(connection) : null;
if (!uri || uri.pathname !== '/localqa_p7')
  throw new Error('P7_REQUIRES_DISPOSABLE_PG_ONLY');

const sampleConfig = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/report.sample.json', import.meta.url),
    'utf8',
  ),
).run.effectiveConfig;

let scratch;
let db;
let root;
let vault;
let actor;
let model;
let coordinator;

const proofOf = (lease) => ({
  taskId: lease.task.id,
  fencingToken: lease.fencingToken,
  leaseToken: lease.leaseToken,
  contextVersion: lease.contextVersion,
});

function makeSnapshot(displayUrl, nodes = []) {
  return parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId: randomUUID(),
    frameIds: ['main'],
    displayUrl,
    title: '用户管理工作台',
    responseStatus: 200,
    capturedAt: new Date().toISOString(),
    stateVersion: 1,
    viewport: { width: 1280, height: 720 },
    nodes: [
      {
        nodeId: 'n_heading',
        frameId: 'main',
        role: 'heading',
        name: '用户管理',
        text: '用户管理',
        visible: true,
        enabled: true,
        bounds: { left: 16, top: 16, width: 240, height: 32 },
      },
      ...nodes,
    ],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  });
}

function makeCaseProposal(title, entryUrl, briefRef) {
  return {
    entryUrl,
    title,
    summary: `验证${title}`,
    preconditions: ['站点可访问'],
    outline: [`在页面检查${title}`],
    criteria: [
      {
        id: 'check_ok',
        kind: 'semantic',
        description: `${title}显示正常`,
        sourceKind: 'user_spec',
        sourceRef: briefRef,
        sourceQuote: title,
        locator: null,
        expectedValue: null,
      },
    ],
  };
}

async function createIsolatedSessionRun({
  name,
  brief = '依次验证用户管理查询、角色筛选、重置筛选',
  actionPolicy = 'non_submitting',
  writeScope = [],
} = {}) {
  const project = await new ProjectRepository(db).create(actor, {
    name: `${name}-${randomUUID().slice(0, 8)}`,
  });
  await new ModelRepository(db, vault).grant(actor, project.id, model.id);

  const targetUrl = 'https://fixture.p7.test/';
  const config = {
    ...sampleConfig,
    allowedOrigins: ['https://fixture.p7.test'],
    actionPolicy,
    writeScope,
    taskIntent: 'flow',
    environmentVersion: null,
    authProfileVersion: null,
    knowledgeVersionIds: [],
    budget: {
      ...DEFAULT_LIMITS,
      maxCases: 20,
      maxPages: 10,
      maxActiveSeconds: 3600,
      concurrency: 4,
    },
    models: Object.fromEntries(
      ['coordinator', 'explorer', 'executor', 'assertion', 'reproducer'].map(
        (role) => [role, { profileId: model.id, version: model.version }],
      ),
    ),
  };

  const run = await coordinator.start(
    actor,
    {
      projectId: project.id,
      targetUrl,
      brief,
    },
    config,
    randomUUID(),
  );

  const scope = {
    projectId: project.id,
    workerId: `p7-worker-${randomUUID().slice(0, 8)}`,
  };
  const runtime = new RuntimeClient(
    coordinator,
    scope,
    new ArtifactStore(join(scratch, project.id)),
    {
      gateway: {
        async call() {
          throw new Error('EXTERNAL_MODEL_MUST_NOT_BE_CALLED_IN_P7_PG_TEST');
        },
      },
    },
  );

  // Complete preflight and enter session round 1 planning
  const preflight = await runtime.claim();
  assert.equal(preflight?.task.summary, 'preflight');
  await runtime.finish(proofOf(preflight), {
    stage: 'preflight',
    checked: true,
  });
  await coordinator.tick(project.id);

  const briefRef = `brief:${hashPayload(brief)}`;
  const readRun = () =>
    coordinator.tx((client) => runDTO(client, project.id, run.id));
  const readRawRun = async () =>
    (
      await root.query(
        'SELECT status, phase, termination_reason, completion, version, context_version FROM runs WHERE project_id=$1 AND id=$2',
        [project.id, run.id],
      )
    ).rows[0];
  const readSession = async () =>
    (
      await root.query(
        'SELECT document FROM run_sessions WHERE project_id=$1 AND run_id=$2',
        [project.id, run.id],
      )
    ).rows[0]?.document ?? null;

  const passExecutorTask = async (
    lease,
    summaryText = '验收标准已确认通过',
  ) => {
    const p = proofOf(lease);
    const work = await runtime.work(p);
    assert.ok(work.definition, 'expected case definition on executor work');
    const bytes = Buffer.from(`evidence-${lease.task.id}`);
    const artifact = await runtime.upload(
      p,
      {
        id: randomUUID(),
        projectId: project.id,
        runId: run.id,
        taskId: lease.task.id,
        caseId: work.definition.id,
        stepId: null,
        snapshotId: null,
        kind: 'screenshot',
        status: 'available',
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        contentUrl: null,
        redaction: 'applied',
        error: null,
        createdAt: new Date().toISOString(),
      },
      bytes,
    );
    await runtime.finish(
      p,
      {
        stage: 'execute',
        oracle: 'agent_report',
        agentReport: {
          status: 'passed',
          summary: summaryText,
          verified: [summaryText],
          gaps: [],
          unattemptedSteps: [],
          criteria: work.definition.criteria.map((c) => ({
            criterionId: c.id,
            result: 'passed',
            reason: summaryText,
            evidenceRefs: [artifact.id],
          })),
          bug: null,
        },
      },
      work.definition.criteria.map((c) => ({
        criterionId: c.id,
        result: 'passed',
        reason: summaryText,
        evidenceRefs: [artifact.id],
      })),
    );
  };

  const runRecoveryTask = async (lease) => {
    const p = proofOf(lease);
    const work = await runtime.work(p);
    assert.equal(work.stage, 'recover');
    assert.ok(work.definition);
    await runtime.finish(
      p,
      { stage: 'recover', replayed: false },
      work.definition.criteria.map((c) => ({
        criterionId: c.id,
        result: 'unknown',
        reason: 'Prior Worker interrupted; original action outcome is unknown',
        evidenceRefs: [],
      })),
      'WORKER_INTERRUPTED',
    );
  };

  return {
    project,
    run,
    targetUrl,
    briefRef,
    scope,
    runtime,
    readRun,
    readRawRun,
    readSession,
    passExecutorTask,
    runRecoveryTask,
  };
}

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'localqa-p7-pg-'));
  await migrate(
    connection,
    new URL('../../storage/migrations/', import.meta.url),
  );
  db = new Database(connection);
  root = new pg.Client({ connectionString: connection });
  await root.connect();
  vault = new SecretVault(1, new Map([[1, randomBytes(32)]]));
  const owner = await new AccountsRepository(db).bootstrap({
    email: 'p7-pg@fixture.test',
    displayName: 'P7 PG Fixture',
    password: randomBytes(24).toString('hex'),
  });
  actor = { userId: owner.id };
  model = await new ModelRepository(db, vault).create(actor, {
    name: 'p7-fixture-model',
    endpoint: 'https://model.p7.test/v1',
    configuredModelId: 'p7-model',
    adapter: 'openai_compatible',
    dataBoundary: 'internal',
  });
  coordinator = new Coordinator({
    db,
    vault,
    serviceActor: actor,
    platformSlots: 16,
    projectSlots: 16,
    controlSlots: 16,
  });
});

after(async () => {
  await root?.end();
  await db?.close();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

test('PG 18: interrupted executor with only settled read-only intents is re-executed once, without recover or worker_failure', async () => {
  const s = await createIsolatedSessionRun({
    name: 'p7-readonly-reexecute',
    brief: '验证只读列表页状态',
  });
  const planner = await s.runtime.claim();
  assert.equal(planner?.task.role, 'coordinator');
  const plannerProof = proofOf(planner);
  await s.runtime.work(plannerProof);
  await s.runtime.finish(plannerProof, {
    stage: 'plan',
    decision: {
      action: 'dispatch',
      rationale: '派发一条只读列表检查',
      cases: [makeCaseProposal('只读列表检查', s.targetUrl, s.briefRef)],
      exploreTargets: [],
      coverageGaps: [],
    },
  });
  const executor = await s.runtime.claim();
  assert.equal(executor?.task.role, 'executor');
  const executorProof = proofOf(executor);
  const work = await s.runtime.work(executorProof);
  assert.ok(work.definition);
  const navigation = await s.runtime.grant(executorProof, {
    name: 'navigate',
    args: { url: s.targetUrl },
  });
  await s.runtime.record(
    executorProof,
    navigation,
    'succeeded',
    makeSnapshot(s.targetUrl),
  );
  const observation = await s.runtime.grant(executorProof, {
    name: 'observe',
    args: {},
  });
  await s.runtime.record(
    executorProof,
    observation,
    'succeeded',
    makeSnapshot(s.targetUrl),
  );
  const intents = (
    await root.query(
      `SELECT business_write_kind,outcome FROM action_intents
       WHERE project_id=$1 AND run_id=$2 AND task_id=$3`,
      [s.project.id, s.run.id, executor.task.id],
    )
  ).rows;
  assert.equal(intents.length, 2);
  assert.ok(
    intents.every(
      (intent) =>
        intent.business_write_kind === null &&
        !['pending', 'unknown'].includes(intent.outcome),
    ),
  );
  await root.query(
    "UPDATE jobs SET lease_until=clock_timestamp()-interval '2 seconds' WHERE id=$1",
    [executor.task.id],
  );
  await root.query(
    "UPDATE task_leases SET lease_until=clock_timestamp()-interval '2 seconds' WHERE task_id=$1",
    [executor.task.id],
  );

  await coordinator.tick(s.project.id);

  const tasks = (
    await root.query(
      `SELECT document->>'summary' AS stage,result,attempt,status
       FROM jobs WHERE project_id=$1 AND run_id=$2 AND role='executor'`,
      [s.project.id, s.run.id],
    )
  ).rows;
  const retry = tasks.find(
    (task) => task.result.readOnlyRetryOf === executor.task.id,
  );
  assert.ok(retry, 'server should enqueue one direct execute retry');
  assert.equal(retry.stage, 'execute');
  assert.equal(retry.attempt, executor.task.attempt + 1);
  assert.equal(
    tasks.some((task) => task.stage === 'recover'),
    false,
  );
  assert.equal((await s.readRawRun()).termination_reason, null);

  // The session planner may be claimed first; the retry is still claimable.
  let retryLease = await s.runtime.claim();
  for (let i = 0; i < 4 && retryLease?.task.summary !== 'execute'; i += 1)
    retryLease = await s.runtime.claim();
  assert.equal(retryLease?.task.summary, 'execute');
  // The retry acts (read-only) before it is interrupted again; an actionless
  // expired lease would simply be requeued under a new fence instead.
  const retryProof = proofOf(retryLease);
  await s.runtime.work(retryProof);
  const retryNavigation = await s.runtime.grant(retryProof, {
    name: 'navigate',
    args: { url: s.targetUrl },
  });
  await s.runtime.record(
    retryProof,
    retryNavigation,
    'succeeded',
    makeSnapshot(s.targetUrl),
  );
  await root.query(
    "UPDATE jobs SET lease_until=clock_timestamp()-interval '2 seconds' WHERE id=$1",
    [retryLease.task.id],
  );
  await root.query(
    "UPDATE task_leases SET lease_until=clock_timestamp()-interval '2 seconds' WHERE task_id=$1",
    [retryLease.task.id],
  );
  await coordinator.tick(s.project.id);
  const afterSecondInterrupt = (
    await root.query(
      `SELECT id,unique_key,document->>'summary' AS stage,result FROM jobs
       WHERE project_id=$1 AND run_id=$2 AND role='executor'`,
      [s.project.id, s.run.id],
    )
  ).rows;
  assert.equal(
    afterSecondInterrupt.filter(
      (task) => task.result.readOnlyRetryOf === executor.task.id,
    ).length,
    1,
    'the same read-only interruption root is re-executed at most once',
  );
  const recoveries = afterSecondInterrupt.filter(
    (task) => task.stage === 'recover',
  );
  assert.equal(recoveries.length, 1);
  assert.ok(recoveries[0].unique_key.includes(retryLease.task.id));
});

test('PG 18 (3f6ea0cc + 550bd3e4): lease-expired executor sets worker_failure, planner transient MODEL_TIMEOUT still retries, retry pass clears runs.termination_reason via guard_run/version_guard, and session finishes completed / normal / complete', async () => {
  const s = await createIsolatedSessionRun({ name: 'p7-e2e-recover' });

  // Round 1 coordinator dispatches 3 cases
  const plan1 = await s.runtime.claim();
  assert.equal(plan1?.task.role, 'coordinator');
  await s.runtime.work(proofOf(plan1));
  await s.runtime.finish(proofOf(plan1), {
    stage: 'plan',
    decision: {
      action: 'dispatch',
      title: '用户管理三项回归',
      rationale: '派发三条用户管理检查用例',
      cases: [
        makeCaseProposal('用户管理查询', s.targetUrl, s.briefRef),
        makeCaseProposal('角色筛选', s.targetUrl, s.briefRef),
        makeCaseProposal('重置筛选', s.targetUrl, s.briefRef),
      ],
      exploreTargets: [],
      coverageGaps: [],
    },
  });

  // Claim all 3 executor tasks
  const exec1 = await s.runtime.claim();
  const exec2 = await s.runtime.claim();
  const exec3 = await s.runtime.claim();
  assert.equal(exec1?.task.role, 'executor');
  assert.equal(exec2?.task.role, 'executor');
  assert.equal(exec3?.task.role, 'executor');

  // Exec 1 opens attempt + records navigate action, then its lease expires!
  const p1 = proofOf(exec1);
  const w1 = await s.runtime.work(p1);
  const interruptedCaseId = w1.definition.id;
  const navGrant = await s.runtime.grant(p1, {
    name: 'navigate',
    args: { url: s.targetUrl },
  });
  await s.runtime.record(p1, navGrant, 'succeeded', makeSnapshot(s.targetUrl));
  // Preserve the fail-closed recovery path with an unresolved action outcome.
  await root.query(
    "UPDATE action_intents SET outcome='unknown' WHERE project_id=$1 AND run_id=$2 AND task_id=$3",
    [s.project.id, s.run.id, exec1.task.id],
  );
  await root.query(
    "UPDATE jobs SET lease_until=clock_timestamp()-interval '2 seconds' WHERE id=$1",
    [exec1.task.id],
  );
  await root.query(
    "UPDATE task_leases SET lease_until=clock_timestamp()-interval '2 seconds' WHERE task_id=$1",
    [exec1.task.id],
  );

  // Tick reaps expired lease, enqueues recover task, and sets runs.termination_reason='worker_failure'
  await coordinator.tick(s.project.id);
  assert.equal((await s.readRawRun()).termination_reason, 'worker_failure');

  // Exec 2 and Exec 3 pass normally
  await s.passExecutorTask(exec2, '角色筛选通过');
  await s.passExecutorTask(exec3, '重置筛选通过');

  // Claim both queued tasks from tick (recover + round 2 coordinator; UUID order is random)
  const claimedA = await s.runtime.claim();
  const claimedB = await s.runtime.claim();
  const batch = [claimedA, claimedB].filter(Boolean);
  const recoverLease = batch.find((l) => l.task.summary === 'recover');
  const plan2Attempt1 = batch.find((l) => l.task.role === 'coordinator');
  assert.ok(recoverLease, 'expected recover task');
  assert.ok(plan2Attempt1, 'expected round 2 coordinator task');

  // Complete the recover task -> writes WORKER_INTERRUPTED verdict
  await s.runRecoveryTask(recoverLease);

  // Before retry runs, runs.termination_reason must still be 'worker_failure'
  assert.equal((await s.readRawRun()).termination_reason, 'worker_failure');

  // Round 2 coordinator hits transient MODEL_TIMEOUT on attempt 1 (550bd3e4 exact scenario!)
  await s.runtime.work(proofOf(plan2Attempt1));
  await s.runtime.stop(proofOf(plan2Attempt1), 'model_failure', {
    code: 'MODEL_TIMEOUT',
    outcome: 'timeout',
  });

  // Must NOT transition to stopping model_failure; must schedule retry attempt 2!
  const afterTimeout = await s.readRawRun();
  assert.equal(afterTimeout.status, 'running');
  assert.equal(afterTimeout.termination_reason, 'worker_failure');
  const retryRow = (
    await root.query(
      "SELECT id, attempt, status FROM jobs WHERE project_id=$1 AND run_id=$2 AND role='coordinator' AND status='queued'",
      [s.project.id, s.run.id],
    )
  ).rows[0];
  assert.ok(retryRow, 'expected queued coordinator retry after MODEL_TIMEOUT');
  assert.equal(retryRow.attempt, 2);

  // Make retry immediately claimable, claim Round 2 attempt 2, and retry the interrupted case
  await root.query(
    "UPDATE jobs SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [retryRow.id],
  );
  const plan2Attempt2 = await s.runtime.claim();
  assert.equal(plan2Attempt2?.task.id, retryRow.id);
  await s.runtime.work(proofOf(plan2Attempt2));
  await s.runtime.finish(proofOf(plan2Attempt2), {
    stage: 'plan',
    decision: {
      action: 'dispatch',
      rationale: '前序任务因容器重启中断且无未决写操作，重跑受阻用例',
      cases: [],
      exploreTargets: [],
      retryCaseIds: [interruptedCaseId],
      coverageGaps: [],
    },
  });

  // Claim and pass the retried executor task (attempt 3)
  const retryExec = await s.runtime.claim();
  assert.equal(retryExec?.task.caseId, interruptedCaseId);
  assert.equal(retryExec?.task.attempt, 3);
  await s.passExecutorTask(retryExec, '用户管理查询重跑通过');

  // Mid-run PostgreSQL runs.termination_reason MUST now be cleared to NULL (guard_run & version_guard verified!)
  const midRun = await s.readRawRun();
  assert.equal(midRun.status, 'running');
  assert.equal(midRun.termination_reason, null);

  // Round 3 coordinator finishes the session
  const plan3 = await s.runtime.claim();
  assert.equal(plan3?.task.role, 'coordinator');
  await s.runtime.work(proofOf(plan3));
  await s.runtime.finish(proofOf(plan3), {
    stage: 'plan',
    decision: {
      action: 'finish',
      rationale: '三条用例全部验证通过，收尾',
      cases: [],
      exploreTargets: [],
      coverageGaps: [],
    },
  });
  await coordinator.tick(s.project.id);

  // Finalizer writes conclusion and tick completes the run
  const finalizer = await s.runtime.claim();
  assert.equal(finalizer?.task.role, 'finalizer');
  const finWork = await s.runtime.work(proofOf(finalizer));
  await s.runtime.finish(proofOf(finalizer), {
    stage: 'finalize',
    conclusion: {
      overview: '三条用户管理回归用例全部通过。',
      caseComments: finWork.session.cases.map((c) => ({
        caseId: c.definition.id,
        comment: '验证通过',
      })),
      coverageGaps: [],
    },
  });
  await coordinator.tick(s.project.id);

  const finalRun = await s.readRun();
  assert.equal(finalRun.status, 'completed');
  assert.equal(finalRun.phase, 'finalize');
  assert.equal(finalRun.terminationReason, 'normal');
  assert.equal(finalRun.completion, 'complete');
  assert.equal(finalRun.stats.cases, 3);
  assert.equal(finalRun.stats.passed, 3);

  const finalSession = await s.readSession();
  assert.equal(finalSession.status, 'complete');
  assert.equal(
    finalSession.coverageGaps.some((gap) => gap.includes('worker_failure')),
    false,
  );
});

test('PG 18 terminal semantics: an unrecovered worker_failure with progress stays completed / worker_failure / partial (unknown business write, unretried WORKER_INTERRUPTED case, lost exploration without later successful work)', async () => {
  // Part A: Interrupted executor left an unknown classified business write -> retry refused, retains worker_failure
  const sWrite = await createIsolatedSessionRun({
    name: 'p7-unknown-write',
    brief: '提交保存测试记录并验证列表',
    actionPolicy: 'approved_workflows',
    writeScope: ['https://fixture.p7.test/'],
  });

  const plan1 = await sWrite.runtime.claim();
  await sWrite.runtime.work(proofOf(plan1));
  await sWrite.runtime.finish(proofOf(plan1), {
    stage: 'plan',
    decision: {
      action: 'dispatch',
      title: '保存记录与只读检查',
      rationale: '派发保存用例与列表查看用例',
      cases: [
        makeCaseProposal('保存测试记录', sWrite.targetUrl, sWrite.briefRef),
        makeCaseProposal('列表只读检查', sWrite.targetUrl, sWrite.briefRef),
      ],
      exploreTargets: [],
      coverageGaps: [],
    },
  });

  const writeExec = await sWrite.runtime.claim();
  const readExec = await sWrite.runtime.claim();
  const wp = proofOf(writeExec);
  const wWork = await sWrite.runtime.work(wp);
  const writeCaseId = wWork.definition.id;

  const nav = await sWrite.runtime.grant(wp, {
    name: 'navigate',
    args: { url: sWrite.targetUrl },
  });
  const formSnap = makeSnapshot(sWrite.targetUrl, [
    {
      nodeId: 'btn_save',
      frameId: 'main',
      role: 'button',
      name: '保存',
      text: '保存',
      inputType: 'submit',
      visible: true,
      enabled: true,
      bounds: { left: 100, top: 200, width: 88, height: 32 },
    },
  ]);
  await sWrite.runtime.record(wp, nav, 'succeeded', formSnap);

  // Grant a classified business write ('save'), then crash before recording outcome!
  const saveGrant = await sWrite.runtime.grant(wp, {
    name: 'click',
    args: {
      target: {
        pageId: formSnap.pageId,
        snapshotId: formSnap.snapshotId,
        frameId: 'main',
        nodeId: 'btn_save',
      },
    },
  });
  assert.ok(saveGrant.id);
  await sWrite.runtime.stop(wp, 'worker_failure');
  await sWrite.passExecutorTask(readExec, '列表只读检查通过');

  await coordinator.tick(sWrite.project.id);
  const wClaimA = await sWrite.runtime.claim();
  const wClaimB = await sWrite.runtime.claim();
  const wBatch = [wClaimA, wClaimB].filter(Boolean);
  const rec = wBatch.find((l) => l.task.summary === 'recover');
  const plan2 = wBatch.find((l) => l.task.role === 'coordinator');
  assert.ok(rec, 'expected recover task for unknown write');
  assert.ok(plan2, 'expected round 2 coordinator task');
  await sWrite.runRecoveryTask(rec);

  // Verify action_intents recorded unknown business write in PostgreSQL
  const intentRow = (
    await root.query(
      'SELECT business_write_kind, outcome FROM action_intents WHERE project_id=$1 AND id=$2',
      [sWrite.project.id, saveGrant.id],
    )
  ).rows[0];
  assert.ok(intentRow.business_write_kind);
  assert.equal(intentRow.outcome, 'unknown');

  // Round 2 coordinator tries retryCaseIds on the unknown-write case (refused by retrySessionCases!)
  await sWrite.runtime.work(proofOf(plan2));
  await sWrite.runtime.finish(proofOf(plan2), {
    stage: 'plan',
    decision: {
      action: 'dispatch',
      rationale: '尝试重跑写操作中断用例',
      cases: [],
      exploreTargets: [],
      retryCaseIds: [writeCaseId],
      coverageGaps: [],
    },
  });
  await coordinator.tick(sWrite.project.id);

  // Round 3 coordinator reviews recover's ACTION_OUTCOME_UNKNOWN verdict + refused retry note and finishes
  const plan3 = await sWrite.runtime.claim();
  assert.equal(plan3?.task.role, 'coordinator');
  await sWrite.runtime.work(proofOf(plan3));
  await sWrite.runtime.finish(proofOf(plan3), {
    stage: 'plan',
    decision: {
      action: 'finish',
      rationale: '保存结果未知且平台禁止重放，停止继续提交并收尾',
      cases: [],
      exploreTargets: [],
      coverageGaps: ['保存操作因执行器中断结果未知'],
    },
  });
  await coordinator.tick(sWrite.project.id);

  const fin = await sWrite.runtime.claim();
  assert.equal(fin?.task.role, 'finalizer');
  await sWrite.runtime.work(proofOf(fin));
  await sWrite.runtime.finish(proofOf(fin), {
    stage: 'finalize',
    conclusion: {
      overview: '写操作结果未知，保留人工核对说明。',
      caseComments: [{ caseId: writeCaseId, comment: '需人工核对写操作结果' }],
      coverageGaps: ['保存操作结果未知'],
    },
  });
  await coordinator.tick(sWrite.project.id);

  const finalWriteRun = await sWrite.readRun();
  assert.equal(finalWriteRun.status, 'completed');
  assert.equal(finalWriteRun.terminationReason, 'worker_failure');
  assert.equal(finalWriteRun.completion, 'partial');
  const writeSession = await sWrite.readSession();
  assert.ok(
    writeSession.coverageGaps.some((g) => g.includes('写操作结果未知')),
  );
  assert.ok(
    writeSession.coverageGaps.some((g) => g.includes('worker_failure')),
  );

  // Part B: Round 1 case passes, Round 2 explorer crashes, Round 3 finishes without superseding Round 2 explorer -> retains completed / worker_failure / partial
  const sLaterExp = await createIsolatedSessionRun({
    name: 'p7-r2-exp-crash',
  });
  const lp1 = await sLaterExp.runtime.claim();
  await sLaterExp.runtime.work(proofOf(lp1));
  await sLaterExp.runtime.finish(proofOf(lp1), {
    stage: 'plan',
    decision: {
      action: 'dispatch',
      title: '首轮用例通过后次轮探索中断',
      rationale: '先验证首轮用例',
      cases: [
        makeCaseProposal(
          '首轮基础查询',
          sLaterExp.targetUrl,
          sLaterExp.briefRef,
        ),
      ],
      exploreTargets: [],
      coverageGaps: [],
    },
  });
  const lExec1 = await sLaterExp.runtime.claim();
  await sLaterExp.passExecutorTask(lExec1, '首轮基础查询通过');

  const lp2 = await sLaterExp.runtime.claim();
  await sLaterExp.runtime.work(proofOf(lp2));
  await sLaterExp.runtime.finish(proofOf(lp2), {
    stage: 'plan',
    decision: {
      action: 'dispatch',
      rationale: '次轮继续探索深层页面',
      cases: [],
      exploreTargets: [sLaterExp.targetUrl],
      coverageGaps: [],
    },
  });
  const lExp2 = await sLaterExp.runtime.claim();
  assert.equal(lExp2?.task.role, 'explorer');
  await sLaterExp.runtime.work(proofOf(lExp2));
  await sLaterExp.runtime.stop(proofOf(lExp2), 'worker_failure');
  await coordinator.tick(sLaterExp.project.id);

  const lp3 = await sLaterExp.runtime.claim();
  await sLaterExp.runtime.work(proofOf(lp3));
  await sLaterExp.runtime.finish(proofOf(lp3), {
    stage: 'plan',
    decision: {
      action: 'finish',
      rationale: '次轮探索中断未补跑，直接收尾',
      cases: [],
      exploreTargets: [],
      coverageGaps: ['次轮深层页面探索中断'],
    },
  });
  await coordinator.tick(sLaterExp.project.id);

  const lFin = await sLaterExp.runtime.claim();
  const lFinWork = await sLaterExp.runtime.work(proofOf(lFin));
  await sLaterExp.runtime.finish(proofOf(lFin), {
    stage: 'finalize',
    conclusion: {
      overview: '首轮通过，次轮探索因执行器中断未完成。',
      caseComments: lFinWork.session.cases.map((c) => ({
        caseId: c.definition.id,
        comment: '首轮验证通过',
      })),
      coverageGaps: ['次轮深层页面探索中断'],
    },
  });
  await coordinator.tick(sLaterExp.project.id);

  const finalLaterExpRun = await sLaterExp.readRun();
  assert.equal(finalLaterExpRun.status, 'completed');
  assert.equal(finalLaterExpRun.terminationReason, 'worker_failure');
  assert.equal(finalLaterExpRun.completion, 'partial');
});

test('PG 18 terminal semantics: a zero-progress exploration crash ends failed / worker_failure / none; a recovered exploration survives a P10 breaker deferral; a recovered exploration with no reachable page ends failed / setup_failure / none', async () => {
  // 1) Explorer crashes on worker_failure and Round 2 finishes with 0 succeeded browser tasks -> failed / worker_failure / none
  const sCrash = await createIsolatedSessionRun({ name: 'p7-exp-crash' });
  const p1 = await sCrash.runtime.claim();
  await sCrash.runtime.work(proofOf(p1));
  await sCrash.runtime.finish(proofOf(p1), {
    stage: 'plan',
    decision: {
      action: 'dispatch',
      title: '首页探索',
      rationale: '先探索首页',
      cases: [],
      exploreTargets: [sCrash.targetUrl],
      coverageGaps: [],
    },
  });
  const expCrash = await sCrash.runtime.claim();
  assert.equal(expCrash?.task.role, 'explorer');
  await sCrash.runtime.work(proofOf(expCrash));
  await sCrash.runtime.stop(proofOf(expCrash), 'worker_failure');
  assert.equal(
    (await sCrash.readRawRun()).termination_reason,
    'worker_failure',
  );

  await coordinator.tick(sCrash.project.id);
  const p2 = await sCrash.runtime.claim();
  await sCrash.runtime.work(proofOf(p2));
  await sCrash.runtime.finish(proofOf(p2), {
    stage: 'plan',
    decision: {
      action: 'finish',
      rationale: '探索执行器故障，结束会话',
      cases: [],
      exploreTargets: [],
      coverageGaps: ['探索中断'],
    },
  });
  await coordinator.tick(sCrash.project.id);
  const finCrash = await sCrash.runtime.claim();
  await sCrash.runtime.work(proofOf(finCrash));
  await sCrash.runtime.finish(proofOf(finCrash), {
    stage: 'finalize',
    conclusion: {
      overview: '未完成有效探索。',
      caseComments: [],
      coverageGaps: ['探索中断'],
    },
  });
  await coordinator.tick(sCrash.project.id);

  const crashFinal = await sCrash.readRun();
  assert.equal(crashFinal.status, 'failed');
  assert.equal(crashFinal.terminationReason, 'worker_failure');
  assert.equal(crashFinal.completion, 'none');

  // 2) Explorer crashes in Round 1, recovers in Round 2 (succeeded even with 0 snapshots), then P10 breaker defers Round 3 planner before exhausting model_failure
  const sRec = await createIsolatedSessionRun({ name: 'p7-exp-rec-p10' });
  const rp1 = await sRec.runtime.claim();
  await sRec.runtime.work(proofOf(rp1));
  await sRec.runtime.finish(proofOf(rp1), {
    stage: 'plan',
    decision: {
      action: 'dispatch',
      title: '探索恢复与熔断验证',
      rationale: '探索入口',
      cases: [],
      exploreTargets: [sRec.targetUrl],
      coverageGaps: [],
    },
  });
  const rexp1 = await sRec.runtime.claim();
  await sRec.runtime.work(proofOf(rexp1));
  await sRec.runtime.stop(proofOf(rexp1), 'worker_failure');

  // Before Round 2 explorer finishes, P10 breaker opens -> Round 2 coordinator still defers cleanly under worker_failure!
  await coordinator.tick(sRec.project.id);
  const rp2 = await sRec.runtime.claim();
  await sRec.runtime.work(proofOf(rp2));
  await root.query(
    `INSERT INTO model_profile_circuit_breakers(profile_id, state, consecutive_failures, trip_count, cooldown_until)
     VALUES ($1, 'open', 3, 1, clock_timestamp() + interval '30 seconds')
     ON CONFLICT (profile_id) DO UPDATE SET state='open', consecutive_failures=3, cooldown_until=clock_timestamp() + interval '30 seconds'`,
    [model.id],
  );
  const deferred = await sRec.runtime.deferModelOutage(proofOf(rp2), {
    code: 'SERVICE_UNAVAILABLE',
    outcome: 'http_503',
  });
  assert.equal(deferred, true);

  // Close breaker, make rp2 available, re-dispatch Round 2 explorer (0 cases!) which succeeds with 0 snapshots -> verifies real ':explorer:explore:session:<round>:' key clears worker_failure!
  await root.query(
    "UPDATE model_profile_circuit_breakers SET state='closed', consecutive_failures=0, cooldown_until=NULL WHERE profile_id=$1",
    [model.id],
  );
  await root.query(
    "UPDATE jobs SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [rp2.task.id],
  );
  const rp2Reclaimed = await sRec.runtime.claim();
  assert.equal(rp2Reclaimed?.task.id, rp2.task.id);
  await sRec.runtime.work(proofOf(rp2Reclaimed));
  await sRec.runtime.finish(proofOf(rp2Reclaimed), {
    stage: 'plan',
    decision: {
      action: 'dispatch',
      rationale: '重新派发探索入口',
      cases: [],
      exploreTargets: [sRec.targetUrl],
      coverageGaps: [],
    },
  });

  const rexp2 = await sRec.runtime.claim();
  assert.equal(rexp2?.task.role, 'explorer');
  await sRec.runtime.work(proofOf(rexp2));
  await sRec.runtime.finish(proofOf(rexp2), {
    stage: 'explore',
    entryUrl: sRec.targetUrl,
    pages: [],
    warnings: ['ACTION_TIMEOUT'],
  });

  // Worker failure from Round 1 explorer is now superseded solely by Round 2 explorer -> runs.termination_reason cleared to null!
  assert.equal((await sRec.readRawRun()).termination_reason, null);

  // Round 3 planner dispatches 1 case (which passes), then Round 4 planner exhausts PLAN_ATTEMPT_LIMIT retries on MODEL_TIMEOUT -> preserves completed / model_failure / partial
  const rp3 = await sRec.runtime.claim();
  assert.equal(rp3?.task.role, 'coordinator');
  await sRec.runtime.work(proofOf(rp3));
  await sRec.runtime.finish(proofOf(rp3), {
    stage: 'plan',
    decision: {
      action: 'dispatch',
      rationale: '补充一条用例',
      cases: [makeCaseProposal('首页标题检查', sRec.targetUrl, sRec.briefRef)],
      exploreTargets: [],
      coverageGaps: [],
    },
  });
  const recExec = await sRec.runtime.claim();
  await sRec.passExecutorTask(recExec, '首页标题检查通过');

  for (let attempt = 1; attempt <= PLAN_ATTEMPT_LIMIT; attempt++) {
    await root.query(
      "UPDATE jobs SET available_at=clock_timestamp()-interval '1 second' WHERE project_id=$1 AND run_id=$2 AND status='queued'",
      [sRec.project.id, sRec.run.id],
    );
    const planAttempt = await sRec.runtime.claim();
    assert.equal(planAttempt?.task.role, 'coordinator');
    assert.equal(planAttempt?.task.attempt, attempt);
    await sRec.runtime.work(proofOf(planAttempt));
    await sRec.runtime.stop(proofOf(planAttempt), 'model_failure', {
      code: 'MODEL_TIMEOUT',
      outcome: 'timeout',
    });
  }
  await coordinator.tick(sRec.project.id);

  const recFinal = await sRec.readRun();
  assert.equal(recFinal.status, 'completed');
  assert.equal(recFinal.terminationReason, 'model_failure');
  assert.equal(recFinal.completion, 'partial');

  // 3) P7 + P1 (1118bec run-outcome.ts) e2e: Round 1 explorer crashes on worker_failure, Round 2 explorer succeeds on healthy worker with 0 reachable pages, Round 3 finishes -> clears worker_failure and ends failed / setup_failure / none!
  const sP1 = await createIsolatedSessionRun({ name: 'p7-p1-setup-failure' });
  const sp1 = await sP1.runtime.claim();
  await sP1.runtime.work(proofOf(sp1));
  await sP1.runtime.finish(proofOf(sp1), {
    stage: 'plan',
    decision: {
      action: 'dispatch',
      title: '不可达入口探索',
      rationale: '探索目标入口',
      cases: [],
      exploreTargets: [sP1.targetUrl],
      coverageGaps: [],
    },
  });
  const sExp1 = await sP1.runtime.claim();
  await sP1.runtime.work(proofOf(sExp1));
  await sP1.runtime.stop(proofOf(sExp1), 'worker_failure');
  assert.equal((await sP1.readRawRun()).termination_reason, 'worker_failure');

  await coordinator.tick(sP1.project.id);
  const sp2 = await sP1.runtime.claim();
  await sP1.runtime.work(proofOf(sp2));
  await sP1.runtime.finish(proofOf(sp2), {
    stage: 'plan',
    decision: {
      action: 'dispatch',
      rationale: '重派探索入口',
      cases: [],
      exploreTargets: [sP1.targetUrl],
      coverageGaps: [],
    },
  });
  const sExp2 = await sP1.runtime.claim();
  await sP1.runtime.work(proofOf(sExp2));
  await sP1.runtime.finish(proofOf(sExp2), {
    stage: 'explore',
    entryUrl: sP1.targetUrl,
    pages: [],
    warnings: ['ACTION_TIMEOUT'],
  });
  assert.equal((await sP1.readRawRun()).termination_reason, null);

  const sp3 = await sP1.runtime.claim();
  await sP1.runtime.work(proofOf(sp3));
  await sP1.runtime.finish(proofOf(sp3), {
    stage: 'plan',
    decision: {
      action: 'finish',
      rationale: '目标入口持续超时无法进入页面，结束会话',
      cases: [],
      exploreTargets: [],
      coverageGaps: ['目标入口超时不可达'],
    },
  });
  await coordinator.tick(sP1.project.id);

  const sFin = await sP1.runtime.claim();
  await sP1.runtime.work(proofOf(sFin));
  await sP1.runtime.finish(proofOf(sFin), {
    stage: 'finalize',
    conclusion: {
      overview: '目标站点不可达，无法开展测试。',
      caseComments: [],
      coverageGaps: ['目标入口超时不可达'],
    },
  });
  await coordinator.tick(sP1.project.id);

  const p1Final = await sP1.readRun();
  assert.equal(p1Final.status, 'failed');
  assert.equal(p1Final.terminationReason, 'setup_failure');
  assert.equal(p1Final.completion, 'none');
  const p1Session = await sP1.readSession();
  assert.equal(
    p1Session.coverageGaps.some((g) => g.includes('worker_failure')),
    false,
  );
  assert.ok(p1Session.coverageGaps.some((g) => g.includes('setup_failure')));
});
