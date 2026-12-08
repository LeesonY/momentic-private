// Business-write hold queries against a disposable PostgreSQL 18 with
// migrations 001-054 and forced RLS: duplicate chains (including cycles and
// dangling links), exact retestOf peers, verified recurrence (origin attempt,
// citation, publication), corroborated cross-run cycles, deleted runs, the
// reproduce admission fallback, and a volume bound for linked runs.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { after, before, test } from 'node:test';
import pg from 'pg';
import {
  AccountsRepository,
  Database,
  ProjectRepository,
  migrate,
  readCaseWriteHolds,
  readFindingSourceWriteHolds,
  readFindingWriteHolds,
  resolveFindingGroups,
} from '../dist/index.js';

const connection = process.env.LOCALQA_TEST_DATABASE_URL;
const uri = connection ? new URL(connection) : null;
if (!uri || uri.pathname !== '/localqa_holds') {
  throw new Error('HOLDS_REQUIRES_DISPOSABLE_PG_ONLY');
}

const MIGRATIONS = new URL('../migrations/', import.meta.url);
const BASE_CONFIG = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/report.sample.json', import.meta.url),
    'utf8',
  ),
).run.effectiveConfig;
const CRITERIA_HASH = 'a'.repeat(64);
const LIVE = ['admission', 'decision'];

let root;
let db;
let projects;
let admin;
let viewer;
let outsider;
let clock = Date.parse('2026-01-01T00:00:00Z');
const nextCreatedAt = () => new Date((clock += 1000)).toISOString();
const randomPass = () => 'Aa1-' + randomBytes(12).toString('hex');

before(async () => {
  await migrate(connection, MIGRATIONS);
  root = new pg.Pool({ connectionString: connection, max: 4 });
  db = new Database(connection);
  const accounts = new AccountsRepository(db);
  projects = new ProjectRepository(db);
  const boot = await accounts.bootstrap({
    email: 'admin@holds.test',
    displayName: 'Holds Admin',
    password: randomPass(),
  });
  admin = { userId: boot.id };
  const [viewerUser, outsiderUser] = await Promise.all(
    ['viewer', 'outsider'].map((name) =>
      accounts.create(admin, {
        email: name + '@holds.test',
        displayName: 'Holds ' + name,
        password: randomPass(),
      }),
    ),
  );
  viewer = { userId: viewerUser.id };
  outsider = { userId: outsiderUser.id };
});

after(async () => {
  await db?.close();
  await root?.end();
});

/** The latest unresolved write per outcome, as readHolds ranks them. */
function hold(...writes) {
  const result = {};
  for (const outcome of ['unknown', 'pending']) {
    const latest = writes
      .filter((w) => w.outcome === outcome)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (latest) result[outcome] = latest.action;
  }
  return result;
}
const holds = (entries) =>
  new Map(
    entries
      .filter(([, writes]) => writes.length)
      .map(([id, writes]) => [id, hold(...writes)]),
  );

function reader(actor) {
  return {
    cases: (run, scope, caseIds) =>
      db.actor(actor, (c) => readCaseWriteHolds(c, run, caseIds, scope)),
    findings: (run, ids, scope) =>
      db.actor(actor, (c) => readFindingWriteHolds(c, run, ids, scope)),
    sources: (run, ids) =>
      db.actor(actor, (c) => readFindingSourceWriteHolds(c, run, ids)),
    groups: (projectId, ids) =>
      db.actor(actor, (c) => resolveFindingGroups(c, projectId, ids)),
  };
}

async function newProject(name) {
  const project = await projects.create(admin, { name });
  await projects.replaceMembers(admin, project.id, {
    expectedVersion: project.version,
    members: [
      { userId: admin.userId, role: 'owner' },
      { userId: viewer.userId, role: 'viewer' },
    ],
  });
  const projectId = project.id;

  async function run({
    taskIntent = 'flow',
    actionPolicy = 'approved_workflows',
    retestFindingIds,
  } = {}) {
    const id = randomUUID();
    const effectiveConfig = {
      ...BASE_CONFIG,
      actionPolicy,
      taskIntent,
      ...(retestFindingIds ? { retestFindingIds } : {}),
    };
    await root.query(
      `INSERT INTO runs(id,project_id,creator_id,display_url,status,phase,completion,effective_config,budget_used)
       VALUES($1,$2,$3,'https://holds.test/','running','execute','none',$4,'{}')`,
      [id, projectId, admin.userId, effectiveConfig],
    );
    await root.query(
      'INSERT INTO run_budgets(project_id,run_id,limits,used) VALUES($1,$2,$3,$4)',
      [projectId, id, BASE_CONFIG.budget, {}],
    );
    return { id, projectId, effectiveConfig };
  }
  async function addCase(r, document = {}) {
    const id = randomUUID();
    await root.query(
      'INSERT INTO run_cases(id,project_id,run_id,document,criteria_hash) VALUES($1,$2,$3,$4,$5)',
      [
        id,
        projectId,
        r.id,
        { id, projectId, runId: r.id, ...document },
        CRITERIA_HASH,
      ],
    );
    return id;
  }
  async function addJob(r, caseId) {
    const id = randomUUID();
    await root.query(
      `INSERT INTO jobs(id,project_id,run_id,case_id,unique_key,role,status,document)
       VALUES($1,$2,$3,$4,$5,'executor','running',$6)`,
      [id, projectId, r.id, caseId, 'holds:' + id, { id, runId: r.id, caseId }],
    );
    return id;
  }
  /** Any attempt freezes its case (guard_attempt). */
  async function addAttempt(r, caseId, { status = 'completed' } = {}) {
    const taskId = await addJob(r, caseId);
    const id = randomUUID();
    await root.query(
      `INSERT INTO case_attempts(id,project_id,run_id,case_id,task_id,attempt_number,status,context_id,started_at,finished_at)
       SELECT $1,$2,$3,$4,$5,count(*)+1,$6,$7,now(),now() FROM case_attempts WHERE case_id=$4`,
      [id, projectId, r.id, caseId, taskId, status, randomUUID()],
    );
    return id;
  }
  async function addFinding(
    r,
    caseId,
    { id = randomUUID(), attempt, caseIds = [caseId], ...document } = {},
  ) {
    const originalAttemptId = attempt ?? (await addAttempt(r, caseId));
    await root.query(
      `INSERT INTO findings(id,project_id,run_id,case_id,original_attempt_id,criteria_hash,fingerprint,kind,status,expected_source,version,document)
       VALUES($1,$2,$3,$4,$5,$6,$7,'functional','suspected','documented',1,$8)`,
      [
        id,
        projectId,
        r.id,
        caseId,
        originalAttemptId,
        CRITERIA_HASH,
        'fp:' + id,
        {
          id,
          runId: r.id,
          kind: 'functional',
          status: 'suspected',
          expectedSource: 'documented',
          version: 1,
          caseIds,
          ...document,
        },
      ],
    );
    return id;
  }
  async function addWrite(r, caseId, outcome = 'unknown', kind = 'save') {
    const taskId = await addJob(r, caseId);
    const reservationId = randomUUID();
    await root.query(
      `INSERT INTO budget_reservations(id,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,status)
       VALUES($1,$2,$3,$4,$5,1,'action','{}','reserved')`,
      [reservationId, projectId, r.id, taskId, randomUUID()],
    );
    const id = randomUUID();
    await root.query(
      `INSERT INTO action_intents(id,project_id,run_id,task_id,fencing_token,context_version,reservation_id,tool_call,outcome,business_write_kind)
       VALUES($1,$2,$3,$4,1,1,$5,$6,$7,$8)`,
      [
        id,
        projectId,
        r.id,
        taskId,
        reservationId,
        { name: 'click' },
        outcome,
        kind,
      ],
    );
    const stepId = randomUUID();
    const createdAt = nextCreatedAt();
    await root.query(
      'INSERT INTO steps(id,project_id,run_id,task_id,case_id,action_id,seq,document) VALUES($1,$2,$3,$4,$5,$6,1,$7)',
      [stepId, projectId, r.id, taskId, caseId, id, { createdAt }],
    );
    return {
      outcome,
      createdAt,
      action: {
        taskId,
        stepId,
        seq: 1,
        toolName: 'click',
        kind,
        sourceRunId: r.id,
        sourceCaseId: caseId,
      },
    };
  }
  async function putSession(r, retests) {
    await root.query(
      `INSERT INTO run_sessions(project_id,run_id,document) VALUES($1,$2,$3)
       ON CONFLICT (project_id,run_id) DO UPDATE SET document=EXCLUDED.document`,
      [projectId, r.id, { retests }],
    );
  }
  async function addRetestEvent(r, retests) {
    await root.query(
      `INSERT INTO run_events(project_id,run_id,seq,type,payload)
       SELECT project_id,id,event_seq+1,'session.updated',$3 FROM runs WHERE project_id=$1 AND id=$2`,
      [projectId, r.id, { retests }],
    );
  }
  async function deleteRun(r) {
    await root.query(
      'INSERT INTO run_deletions(project_id,run_id,deleted_by) VALUES($1,$2,$3)',
      [projectId, r.id, admin.userId],
    );
  }
  return {
    projectId,
    run,
    addCase,
    addAttempt,
    addFinding,
    addWrite,
    putSession,
    addRetestEvent,
    deleteRun,
  };
}

test('duplicate chains with cycles and dangling links: report groups, live peers, canonical groups and RLS', async () => {
  const f = await newProject('holds duplicates');
  const as = reader(admin);
  const S = await f.run();
  const s = [];
  for (let i = 0; i < 7; i++) s.push(await f.addCase(S));
  const F = await f.addFinding(S, s[0]);
  const A1 = await f.addFinding(S, s[1], { duplicateOf: F.toUpperCase() });
  const A2 = await f.addFinding(S, s[2], { duplicateOf: A1 });
  const X = randomUUID();
  const Y = randomUUID();
  await f.addFinding(S, s[3], { id: X, duplicateOf: Y });
  await f.addFinding(S, s[4], { id: Y, duplicateOf: X });
  const D = await f.addFinding(S, s[5], { duplicateOf: randomUUID() });
  const w1 = await f.addWrite(S, s[0]);
  const w3 = await f.addWrite(S, s[2], 'pending');
  const w4 = await f.addWrite(S, s[3]);
  const w6 = await f.addWrite(S, s[5], 'pending');
  await f.addWrite(S, s[6]); // A sibling case without any Finding.

  const R = await f.run();
  const r1 = await f.addCase(R, { retestOf: A2.toUpperCase() });
  const r2 = await f.addCase(R, { retestOf: X });
  const r3 = await f.addCase(R, { retestOf: D });
  await f.addCase(R, { retestOf: randomUUID() });
  await f.addCase(R, { retestOf: 'not-a-uuid' });
  await f.addCase(R);
  const wr2 = await f.addWrite(R, r2);
  // A peer retest of the group root in another run counts for live scopes only.
  const R2 = await f.run();
  const wq = await f.addWrite(
    R2,
    await f.addCase(R2, { retestOf: F }),
    'pending',
  );

  const ids = [F, A1, A2, X, Y, D];
  const report = holds([
    [F, [w1, w3]],
    [A1, [w1, w3]],
    [A2, [w1, w3]],
    [X, [w4]],
    [Y, [w4]],
    [D, [w6]],
  ]);
  assert.deepEqual(await as.sources(S, ids), report);
  for (const scope of LIVE)
    assert.deepEqual(
      await as.findings(S, ids, scope),
      holds([
        [F, [w1, w3, wq]],
        [A1, [w1, w3, wq]],
        [A2, [w1, w3, wq]],
        [X, [w4, wr2]],
        [Y, [w4, wr2]],
        [D, [w6]],
      ]),
    );
  const caseReport = holds([
    [r1, [w1, w3]],
    [r2, [w4, wr2]],
    [r3, [w6]],
  ]);
  assert.deepEqual(await as.cases(R, 'report'), caseReport);
  const caseLive = holds([
    [r1, [w1, w3, wq]],
    [r2, [w4, wr2]],
    [r3, [w6]],
  ]);
  for (const scope of LIVE) {
    assert.deepEqual(await as.cases(R, scope), caseLive);
    assert.deepEqual(
      await as.cases(R, scope, [r1.toUpperCase()]),
      new Map([[r1, caseLive.get(r1)]]),
    );
  }
  // Forced RLS: a project viewer reads the same ledger, an outsider nothing.
  assert.deepEqual(await reader(viewer).cases(R, 'admission'), caseLive);
  assert.deepEqual(await reader(viewer).sources(S, ids), report);
  assert.deepEqual(await reader(outsider).cases(R, 'admission'), new Map());
  assert.deepEqual(await reader(outsider).findings(S, ids), new Map());

  const group = { findingId: F, memberIds: [F, A1, A2].sort() };
  assert.deepEqual(
    await as.groups(f.projectId, [A2, X, D, F]),
    new Map([
      [A2, group],
      [F, group],
    ]),
  );
});

test('verified recurrence: origin only backward, frozen citation both ways, publication adds the reverse edge, deleted runs drop out', async () => {
  const f = await newProject('holds recurrence');
  const as = reader(admin);
  const P = await f.run();
  const p1 = await f.addCase(P);
  const p2 = await f.addCase(P);
  const O = await f.addFinding(P, p1);
  const O2 = await f.addFinding(P, p2, { duplicateOf: O });
  const wp1 = await f.addWrite(P, p1);

  // B: G's completed original attempt on the frozen retest case of O2.
  const B = await f.run();
  const b1 = await f.addCase(B, { retestOf: O2.toUpperCase() });
  const b2 = await f.addCase(B);
  const G = await f.addFinding(B, b1);
  const G2 = await f.addFinding(B, b2, { duplicateOf: G });
  const wb2 = await f.addWrite(B, b2, 'pending');

  // C: an interrupted origin, but a frozen case citing O's group.
  const C = await f.run();
  const c1 = await f.addCase(C, { retestOf: O });
  const c2 = await f.addCase(C);
  const H = await f.addFinding(C, c1, {
    attempt: await f.addAttempt(C, c1, { status: 'interrupted' }),
    caseIds: [c1, c2],
    recurrenceOf: O2,
  });
  const wc2 = await f.addWrite(C, c2);

  // D: a citation through an unfrozen merged retest case.
  const D = await f.run();
  const d0 = await f.addCase(D);
  const d1 = await f.addCase(D, { retestOf: O });
  const K = await f.addFinding(D, d0, { caseIds: [d0, d1], recurrenceOf: O });
  const wd0 = await f.addWrite(D, d0);

  // E: a plain peer retest of the alias.
  const E = await f.run();
  const we1 = await f.addWrite(
    E,
    await f.addCase(E, { retestOf: O2 }),
    'pending',
  );

  // Q: a peer in a run that is deleted later.
  const Q = await f.run();
  const wq = await f.addWrite(
    Q,
    await f.addCase(Q, { retestOf: O }),
    'pending',
  );

  const ids = [O, O2, G, G2, H, K];
  const live = (extra = []) =>
    holds([
      [O, [wp1, wc2, we1, wq, ...extra]],
      [O2, [wp1, wc2, we1, wq, ...extra]],
      [G, [wb2, wp1, wc2, we1, wq, ...extra]],
      [G2, [wb2, wp1, wc2, we1, wq, ...extra]],
      [H, [wc2, wp1, we1, wq, ...extra]],
      [K, [wd0, wp1, wc2, we1, wq]],
    ]);
  const report = holds([
    [O, [wp1]],
    [O2, [wp1]],
    [G, [wb2]],
    [G2, [wb2]],
    [H, [wc2]],
    [K, [wd0]],
  ]);
  for (const scope of LIVE)
    assert.deepEqual(await as.findings(P, ids, scope), live());
  assert.deepEqual(await as.sources(P, ids), report);
  for (const scope of LIVE) {
    assert.deepEqual(
      await as.cases(B, scope, [b1]),
      holds([[b1, [wp1, wc2, we1, wq]]]),
      'b1 starts at its retestOf target O2; G only links backward, so wb2 stays out',
    );
    assert.deepEqual(
      await as.cases(D, scope, [d1]),
      holds([[d1, [wp1, wc2, we1, wq]]]),
      'd1 reaches O, but not its unpublished, unfrozen occurrence K',
    );
  }
  assert.deepEqual(await as.cases(D, 'report', [d1]), holds([[d1, [wp1]]]));

  // An inconclusive session row does not undo the recurred publication event.
  const recurred = {
    findingId: O2.toUpperCase(),
    recurrenceFindingId: K,
    caseId: d1.toUpperCase(),
    outcome: 'recurred',
  };
  await f.addRetestEvent(D, [recurred]);
  await f.putSession(D, [{ ...recurred, outcome: 'inconclusive' }]);
  for (const scope of LIVE) {
    assert.deepEqual(await as.findings(P, ids, scope), live([wd0]));
    assert.deepEqual(
      await as.cases(D, scope, [d1]),
      holds([[d1, [wd0, wp1, wc2, we1, wq]]]),
    );
  }
  assert.deepEqual(await as.sources(P, ids), report);

  await f.deleteRun(Q);
  for (const scope of LIVE) {
    const withoutQ = live([wd0]);
    for (const [id, writes] of [
      [O, [wp1, wc2, we1, wd0]],
      [G, [wb2, wp1, wc2, we1, wd0]],
      [K, [wd0, wp1, wc2, we1]],
    ])
      withoutQ.set(id, hold(...writes));
    const actual = await as.findings(P, [O, G, K], scope);
    assert.deepEqual(
      actual,
      new Map([O, G, K].map((id) => [id, withoutQ.get(id)])),
    );
  }
});

test('corroborated cross-run cycles terminate and stay exact', async () => {
  const f = await newProject('holds cycles');
  const as = reader(admin);
  const z1 = randomUUID();
  const z2 = randomUUID();
  const E1 = await f.run();
  const E2 = await f.run();
  const e1 = await f.addCase(E1, { retestOf: z2 });
  const e2 = await f.addCase(E2, { retestOf: z1 });
  await f.addFinding(E1, e1, { id: z1, recurrenceOf: z2 });
  await f.addFinding(E2, e2, { id: z2, recurrenceOf: z1 });
  const lonely = await f.addFinding(E2, await f.addCase(E2), {
    recurrenceOf: z1,
  });
  const wz = await f.addWrite(E1, e1);
  for (const scope of LIVE) {
    assert.deepEqual(
      await as.findings(E1, [z1, z2, lonely], scope),
      holds([
        [z1, [wz]],
        [z2, [wz]],
      ]),
    );
    assert.deepEqual(await as.cases(E2, scope), holds([[e2, [wz]]]));
  }
  assert.deepEqual(await as.sources(E1, [z1, z2]), holds([[z1, [wz]]]));
});

test('a reproduce run admits its requested Findings only for cases without retestOf', async () => {
  const f = await newProject('holds reproduce');
  const as = reader(admin);
  const S = await f.run();
  const s1 = await f.addCase(S);
  const F = await f.addFinding(S, s1);
  const ws = await f.addWrite(S, s1);
  const N = await f.run({
    taskIntent: 'reproduce',
    retestFindingIds: [F.toUpperCase()],
  });
  const n1 = await f.addCase(N);
  const n2 = await f.addCase(N, { retestOf: randomUUID() });
  const wn1 = await f.addWrite(N, n1, 'pending');
  assert.deepEqual(await as.cases(N, 'admission'), holds([[n1, [ws, wn1]]]));
  for (const scope of ['decision', 'report'])
    assert.deepEqual(await as.cases(N, scope), holds([[n1, [wn1]]]));
  assert.deepEqual(
    await as.cases(N, 'admission', [n1]),
    holds([[n1, [ws, wn1]]]),
    'only the requested-Finding fallback can reach F',
  );
  assert.deepEqual(await as.cases(N, 'admission', [n2]), new Map());
  const readOnly = {
    ...N,
    effectiveConfig: { ...N.effectiveConfig, actionPolicy: 'non_submitting' },
  };
  assert.deepEqual(await as.cases(readOnly, 'admission'), new Map());
  assert.deepEqual(await as.findings(readOnly, [F], 'admission'), new Map());
  assert.deepEqual(
    await as.findings(readOnly, [F], 'decision'),
    holds([[F, [ws]]]),
  );
});

test(
  'volume: linked-run holds stay fast and use the 054 partial index',
  { timeout: 300_000 },
  async () => {
    const f = await newProject('holds volume');
    const as = reader(admin);
    const findings = [];
    for (let r = 0; r < 60; r++) {
      const run = await f.run();
      let parent = null;
      for (let i = 0; i < 5; i++) {
        const caseId = await f.addCase(run);
        const id = await f.addFinding(
          run,
          caseId,
          i > 0 && i < 3 ? { duplicateOf: parent } : {},
        );
        if (i < 2) parent = id;
        findings.push({ run, id, caseId });
      }
    }
    const retestRuns = [];
    for (let r = 0; r < 30; r++) {
      const run = await f.run();
      const prior = findings[(r * 7) % findings.length];
      const c = await f.addCase(run, { retestOf: prior.id });
      await f.addFinding(run, c, { recurrenceOf: prior.id });
      await f.addCase(run);
      await f.addCase(run);
      retestRuns.push(run);
    }
    for (let r = 0; r < 40; r++) {
      const run = await f.run();
      for (let i = 0; i < 10; i++) await f.addCase(run);
    }
    const plain = await f.run();
    for (let i = 0; i < 10; i++) await f.addCase(plain);
    await f.addWrite(findings[0].run, findings[0].caseId);
    await f.addWrite(retestRuns[0], await f.addCase(retestRuns[0]), 'pending');
    await root.query('ANALYZE run_cases, findings');

    const timed = async (label, fn, boundMs) => {
      await fn(); // Warm the session's plpgsql policy functions.
      const started = performance.now();
      await fn();
      const ms = performance.now() - started;
      assert.ok(ms < boundMs, label + ' took ' + ms.toFixed(0) + ' ms');
    };
    for (const scope of [...LIVE, 'report']) {
      await timed(
        scope + ' all cases of a linked run',
        () => as.cases(retestRuns[0], scope),
        3000,
      );
      await timed(scope + ' plain run', () => as.cases(plain, scope), 1000);
    }
    const some = findings.slice(0, 20).map(({ id }) => id);
    for (const scope of LIVE)
      await timed(
        'findings ' + scope,
        () => as.findings(retestRuns[0], some, scope),
        3000,
      );
    await timed('finding sources', () => as.sources(retestRuns[0], some), 3000);

    const { rows } = await root.query(
      "SELECT indexdef FROM pg_indexes WHERE indexname='run_cases_retest_of'",
    );
    assert.match(
      rows[0]?.indexdef ?? '',
      /\(project_id, lower\(\(document ->> 'retestOf'::text\)\)\) WHERE \(document \? 'retestOf'::text\)/,
    );
    let sql;
    let params;
    await readCaseWriteHolds(
      {
        query: async (text, values) => {
          sql = text;
          params = values;
          return { rows: [] };
        },
      },
      retestRuns[0],
      undefined,
      'admission',
    );
    const plan = await db.actor(admin, async (c) =>
      (await c.query('EXPLAIN ' + sql, params)).rows
        .map((row) => row['QUERY PLAN'])
        .join('\n'),
    );
    assert.match(plan, /run_cases_retest_of/);
  },
);
