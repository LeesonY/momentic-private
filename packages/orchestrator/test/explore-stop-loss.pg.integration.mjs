// P21 #2 against a disposable PostgreSQL 18 only (scripts/test-pg.mjs): the
// sign-in summary query that now also counts non-credential failures, and the
// explore stop-loss over real jobs rows (jsonb results, finished_at order).
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import {
  AccountsRepository,
  ConfigurationRepository,
  Database,
  ModelRepository,
  ProjectRepository,
  SecretVault,
  migrate,
  runDTO,
} from '@localqa/storage';
import { AUTH_PROFILE_BREAKER_MESSAGE, Coordinator } from '../dist/index.js';

const pg = createRequire(
  new URL('../../storage/package.json', import.meta.url),
)('pg');

const connection = process.env.LOCALQA_TEST_DATABASE_URL;
if (!connection) throw new Error('LOCALQA_TEST_DATABASE_URL is required');

const ORIGIN = 'https://fixture.stoploss.test';
const TARGET = ORIGIN + '/';
const example = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/report.sample.json', import.meta.url),
    'utf8',
  ),
).run.effectiveConfig;
const EMPTY_USED = {
  activeSeconds: 0,
  actions: 0,
  modelCalls: 0,
  reproductions: 0,
  totalTokens: 0,
};
const randomPass = () => 'Aa1-' + randomBytes(12).toString('hex');

let db, root, admin, owner, project, model, env, profile, coordinator;
const asActor = (user) => ({ userId: user.id });

async function seedRun(session) {
  const runId = randomUUID();
  const bindings = Object.fromEntries(
    ['coordinator', 'explorer', 'executor', 'assertion', 'reproducer'].map(
      (role) => [role, { profileId: model.id, version: model.version }],
    ),
  );
  const effective = {
    ...example,
    allowedOrigins: [ORIGIN],
    environmentVersion: 1,
    authProfileVersion: profile.version,
    models: bindings,
    knowledgeVersionIds: [],
    taskIntent: 'flow',
    writeScope: [],
    budget: { ...example.budget, concurrency: 4, maxActiveSeconds: 3600 },
  };
  await root.query(
    `INSERT INTO runs (
       id, project_id, creator_id, display_url, status, phase, completion,
       termination_reason, context_version, version, effective_config,
       budget_used, execution_mode, environment_id, environment_version,
       auth_profile_id, auth_profile_version
     ) VALUES ($1,$2,$3,$4,'running','explore','none',NULL,1,1,$5,$6,'smoke',$7,1,$8,$9)`,
    [
      runId,
      project.id,
      owner.id,
      TARGET,
      effective,
      EMPTY_USED,
      env.id,
      profile.id,
      profile.version,
    ],
  );
  await root.query(
    'INSERT INTO run_budgets(project_id, run_id, limits, used) VALUES ($1,$2,$3,$4)',
    [project.id, runId, effective.budget, EMPTY_USED],
  );
  for (const role of Object.keys(bindings))
    await root.query(
      'INSERT INTO run_model_bindings(project_id, run_id, role, profile_id, version) VALUES ($1,$2,$3,$4,$5)',
      [project.id, runId, role, model.id, model.version],
    );
  await root.query(
    'INSERT INTO run_sessions(project_id, run_id, document) VALUES ($1,$2,$3)',
    [
      project.id,
      runId,
      {
        objective: '登录后检查首页',
        plan: '',
        caseIds: [],
        exploredUrls: [],
        coverageGaps: [],
        summary: '',
        history: [],
        ...session,
      },
    ],
  );
  return runId;
}

async function seedCase(runId) {
  const caseId = randomUUID();
  await root.query(
    'INSERT INTO run_cases(id, project_id, run_id, document, criteria_hash) VALUES ($1,$2,$3,$4,$5)',
    [
      caseId,
      project.id,
      runId,
      {
        id: caseId,
        runId,
        projectId: project.id,
        version: 1,
        title: '首页可见',
        summary: '检查首页',
        preconditions: [],
        outline: ['Navigate ' + TARGET],
        criteria: [
          {
            id: 'main.visible',
            kind: 'element_visible',
            description: '主内容可见',
            sourceKind: 'generic_smoke',
            sourceRef: 'stoploss:main',
            locator: { by: 'role', value: 'main' },
          },
        ],
        requiresLogin: true,
      },
      'c'.repeat(64),
    ],
  );
  return caseId;
}

/** A finished task row as Coordinator.finish leaves it. */
async function addJob(
  runId,
  { role, stage, at, result, caseId = null, status = 'succeeded' },
) {
  const id = randomUUID();
  await root.query(
    `INSERT INTO jobs (id,project_id,run_id,case_id,unique_key,role,status,attempt,document,result,finished_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8,$9,$10::timestamptz)`,
    [
      id,
      project.id,
      runId,
      caseId,
      'stoploss:' + id + ':v1:1',
      role,
      status,
      {
        id,
        runId,
        role,
        caseId,
        status,
        attempt: 1,
        summary: stage,
        elapsedSeconds: 0,
      },
      { stage, ...result },
      new Date(
        Date.parse('2026-12-09T00:00:00.000Z') + at * 1000,
      ).toISOString(),
    ],
  );
  return id;
}

const signInFailure = (reasonCode, text) => ({
  pages: [],
  coverage: 'Not explored',
  warnings: ['登录未成功，没有执行：' + text],
  signInFailure: reasonCode ? { reasonCode, text } : { text },
});
const explore = (runId, at, reasonCode, text) =>
  addJob(runId, {
    role: 'explorer',
    stage: 'explore',
    at,
    result: { entryUrl: TARGET, ...signInFailure(reasonCode, text) },
  });
const inRun = (runId, work) =>
  coordinator.tx(async (client) =>
    work(client, await runDTO(client, project.id, runId)),
  );
const readJobs = (client, runId) =>
  client
    .query('SELECT * FROM jobs WHERE project_id=$1 AND run_id=$2', [
      project.id,
      runId,
    ])
    .then((result) => result.rows);
const readSession = async (runId) =>
  (
    await root.query(
      'SELECT document FROM run_sessions WHERE project_id=$1 AND run_id=$2',
      [project.id, runId],
    )
  ).rows[0].document;
const jobsByRole = async (runId, role) =>
  (
    await root.query(
      'SELECT status FROM jobs WHERE project_id=$1 AND run_id=$2 AND role=$3',
      [project.id, runId, role],
    )
  ).rows;

before(async () => {
  await migrate(connection);
  root = new pg.Pool({ connectionString: connection, max: 4 });
  const vault = new SecretVault(1, new Map([[1, randomBytes(32)]]));
  db = new Database(connection);
  const accounts = new AccountsRepository(db);
  const projects = new ProjectRepository(db);
  const models = new ModelRepository(db, vault);
  const configs = new ConfigurationRepository(db, vault);
  const boot = await accounts.bootstrap({
    email: 'admin@stoploss.test',
    displayName: 'Stoploss Admin',
    password: randomPass(),
  });
  admin = { userId: boot.id };
  owner = await accounts.create(admin, {
    email: 'owner@stoploss.test',
    displayName: 'Stoploss Owner',
    password: randomPass(),
  });
  project = await projects.create(admin, { name: 'Stoploss Project' });
  await projects.replaceMembers(admin, project.id, {
    expectedVersion: project.version,
    members: [{ userId: owner.id, role: 'owner' }],
  });
  model = await models.create(admin, {
    name: 'stoploss-model',
    endpoint: 'https://model.stoploss.test/v1',
    configuredModelId: 'stoploss-chat',
    adapter: 'openai_compatible',
    dataBoundary: 'internal',
    apiKey: 'sk-' + randomBytes(16).toString('hex'),
  });
  model =
    (await models.recordProbe(admin, model.id, model.version, {
      status: 'ready',
      capabilities: {
        structuredOutput: true,
        nativeTools: true,
        imageInput: false,
      },
    })) ?? model;
  await models.grant(admin, project.id, model.id);
  env = await configs.createEnvironment(asActor(owner), project.id, {
    name: 'Stoploss Env',
    baseUrl: TARGET,
    allowedOrigins: [ORIGIN],
    excludedPaths: [],
    tlsPolicy: 'strict',
    defaultAuthProfileId: null,
  });
  profile = await configs.createAuthProfile(asActor(owner), project.id, {
    environmentId: env.id,
    name: 'Stoploss Login',
    mode: 'agent',
    sharingPolicy: 'shared_state',
    allowedOrigins: [ORIGIN],
    agentConfig: {
      loginUrl: ORIGIN + '/login',
      instructions: '使用 USERNAME 与 PASSWORD 登录',
      variables: [
        { name: 'USERNAME', sensitive: false },
        { name: 'PASSWORD', sensitive: true },
      ],
    },
    secretInput: { USERNAME: 'qa_user', PASSWORD: randomPass() },
  });
  coordinator = new Coordinator({
    db,
    vault,
    serviceActor: admin,
    platformSlots: 8,
    projectSlots: 8,
  });
});

after(async () => {
  await root?.end();
  await db?.close();
});

test('signIn on PostgreSQL counts non-credential failures apart, leaves out transient and refused ones, and the stop-loss reads real explorer rows', async () => {
  const runId = await seedRun({ round: 3, status: 'reviewing' });
  const caseId = await seedCase(runId);
  await explore(runId, 1, 'AUTH_FAILED', AUTH_PROFILE_BREAKER_MESSAGE);
  await addJob(runId, {
    role: 'executor',
    stage: 'execute',
    at: 2,
    caseId,
    result: {
      signInFailure: {
        reasonCode: 'AGENT_LOGIN_BLOCKED',
        text: '页面提示：密码错误',
      },
    },
  });
  // No reason code at all: counted as AUTH_FAILED, like loginReportText.
  await explore(runId, 3, null, '登录没有完成。');
  await addJob(runId, {
    role: 'executor',
    stage: 'execute',
    at: 4,
    caseId,
    result: {
      signInFailure: {
        reasonCode: 'BROWSER_UNAVAILABLE',
        text: '登录页或认证服务连接失败（超时或不可达），没能完成登录。',
      },
    },
  });
  await explore(
    runId,
    5,
    'MODEL_TIMEOUT',
    '登录代理调用模型超时，没能完成登录。',
  );
  await addJob(runId, {
    role: 'executor',
    stage: 'execute',
    at: 6,
    caseId,
    result: {
      signInFailure: { reasonCode: 'RATE_LIMITED', text: '账号被占用' },
    },
  });
  const context = await inRun(runId, (client, run) =>
    coordinator.sessions.context(client, run),
  );
  assert.equal(context.signIn.failed, 1);
  assert.equal(context.signIn.lastFailure, '页面提示：密码错误');
  assert.equal(context.signIn.blockedNonCredential, 3);
  assert.deepEqual(context.signIn.lastNonCredentialFailure, {
    reasonCode: 'BROWSER_UNAVAILABLE',
    text: '登录页或认证服务连接失败（超时或不可达），没能完成登录。',
  });
  // Two AUTH_FAILED explores of the same target; the later MODEL_TIMEOUT one
  // neither counts nor resets.
  assert.deepEqual(context.exploreStopLoss, [
    {
      url: TARGET,
      signedOut: false,
      reasonCode: 'AUTH_FAILED',
      failures: 2,
      detail: '登录没有完成。',
    },
  ]);
});

test('advance on PostgreSQL finishes a stopped session with no case and no observation instead of planning again', async () => {
  const runId = await seedRun({ round: 2, status: 'working' });
  const first = await explore(
    runId,
    1,
    'AUTH_FAILED',
    AUTH_PROFILE_BREAKER_MESSAGE,
  );
  await root.query(
    "UPDATE run_sessions SET document=jsonb_set(document,'{reviewedTaskIds}',$3::jsonb) WHERE project_id=$1 AND run_id=$2",
    [project.id, runId, JSON.stringify([first])],
  );
  await explore(runId, 2, 'AUTH_FAILED', AUTH_PROFILE_BREAKER_MESSAGE);
  await inRun(runId, async (client, run) =>
    coordinator.sessions.advance(client, run, await readJobs(client, runId)),
  );
  assert.deepEqual(await jobsByRole(runId, 'coordinator'), []);
  assert.deepEqual(await jobsByRole(runId, 'finalizer'), [
    { status: 'queued' },
  ]);
  const run = (await root.query('SELECT phase FROM runs WHERE id=$1', [runId]))
    .rows[0];
  assert.equal(run.phase, 'finalize');
  const session = await readSession(runId);
  assert.equal(session.status, 'finalizing');
  const gaps = session.coverageGaps;
  const stop = gaps.find((gap) => gap.startsWith('探索止损收尾'));
  assert.ok(stop?.includes(TARGET + ' 连续 2 次 AUTH_FAILED'), stop);
  assert.ok(stop.includes('该认证配置登录失败'), stop);
  assert.equal(
    gaps.filter((gap) => gap.startsWith('探索 ' + TARGET + ' 受阻')).length,
    1,
  );
  assert.ok(
    gaps.some((gap) => /^探索 .*（×2）$/u.test(gap)),
    gaps.join('\n'),
  );
});

test('advance on PostgreSQL still plans when a refused credential leaves the planner its account question', async () => {
  const runId = await seedRun({ round: 2, status: 'working' });
  const caseless = await explore(runId, 1, 'AUTH_FAILED', '登录没有完成。');
  // An explicit agent block counts as a refused sign-in (signIn.failed).
  const refused = await addJob(runId, {
    role: 'explorer',
    stage: 'explore',
    at: 2,
    result: {
      entryUrl: ORIGIN + '/home',
      ...signInFailure('AGENT_LOGIN_BLOCKED', '页面提示：密码错误'),
    },
  });
  await root.query(
    "UPDATE run_sessions SET document=jsonb_set(document,'{reviewedTaskIds}',$3::jsonb) WHERE project_id=$1 AND run_id=$2",
    [project.id, runId, JSON.stringify([caseless, refused])],
  );
  await explore(runId, 3, 'AUTH_FAILED', '登录没有完成。');
  await inRun(runId, async (client, run) =>
    coordinator.sessions.advance(client, run, await readJobs(client, runId)),
  );
  assert.deepEqual(await jobsByRole(runId, 'coordinator'), [
    { status: 'queued' },
  ]);
  assert.deepEqual(await jobsByRole(runId, 'finalizer'), []);
  assert.equal((await readSession(runId)).status, 'reviewing');
});

test('applyPlan on PostgreSQL refuses the stopped target and finishes without an EMPTY_DISPATCH retry', async () => {
  const runId = await seedRun({ round: 3, status: 'reviewing' });
  const done = [
    await explore(runId, 1, 'AUTH_FAILED', '登录没有完成。'),
    await explore(runId, 2, 'AUTH_FAILED', '登录没有完成。'),
  ];
  await root.query(
    "UPDATE run_sessions SET document=jsonb_set(document,'{reviewedTaskIds}',$3::jsonb) WHERE project_id=$1 AND run_id=$2",
    [project.id, runId, JSON.stringify(done)],
  );
  const planner = await addJob(runId, {
    role: 'coordinator',
    stage: 'plan',
    at: 3,
    status: 'running',
    result: { sessionRound: 3 },
  });
  await inRun(runId, async (client, run) => {
    const job = (
      await client.query('SELECT * FROM jobs WHERE id=$1', [planner])
    ).rows[0];
    await coordinator.sessions.applyPlan(client, run, job, {
      action: 'dispatch',
      rationale: '重新探索入口',
      cases: [],
      exploreTargets: [TARGET],
      coverageGaps: [],
    });
  });
  assert.equal((await jobsByRole(runId, 'explorer')).length, 2);
  const session = await readSession(runId);
  assert.equal(session.status, 'finalizing');
  assert.equal(session.lastPlanFailure, null);
  assert.ok(
    session.coverageGaps.includes(
      '探索已止损：' +
        TARGET +
        ' 已连续 2 次因 AUTH_FAILED 失败且没有取得页面，本会话不再派发该探索。',
    ),
  );
  assert.ok(session.coverageGaps.some((gap) => gap.startsWith('探索止损收尾')));
});
