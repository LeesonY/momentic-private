// Pure Node: execute the real ledger predicates in SQLite (PG syntax adapted)
// and real Coordinator admission/settlement over file-local fixtures.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { BrowserSessionImpl } from '@localqa/browser';
import {
  hashPayload,
  NO_WRITE_OBSERVED_SUMMARY,
  readCaseWriteHolds,
  readFindingWriteHolds,
} from '@localqa/storage';
import { Coordinator } from '../dist/core.js';
import { WRITE_HOLD_WAIT_MS } from '../dist/write-safety.js';
import { sessionFixture } from './fixtures/session.mjs';

const rows = (items = []) => ({ rows: items, rowCount: items.length });
const migration = readFileSync(
  new URL(
    '../../storage/migrations/046_business_write_intents.sql',
    import.meta.url,
  ),
  'utf8',
);

const writeHoldQuery = (sql) =>
  sql.includes('a.business_write_kind AS kind') ||
  sql.includes('SELECT a.subject_id,a.finding_id,m.member_id');

function writeLedger(t, fixture = sessionFixture({ phase: 'execute' })) {
  const { run, client, state } = fixture;
  run.effectiveConfig.actionPolicy = 'approved_workflows';
  run.effectiveConfig.writeScope = ['https://fixture.test/'];
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE run_cases(id PRIMARY KEY,project_id,run_id,document,frozen INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE case_attempts(id PRIMARY KEY,project_id,run_id,case_id,task_id,status,started_at,finished_at);
    CREATE TABLE findings(id PRIMARY KEY,project_id,run_id,case_id,original_attempt_id,document,status,version,reproduction_id);
    CREATE TABLE run_sessions(project_id,run_id,document,PRIMARY KEY(project_id,run_id));
    CREATE TABLE run_events(project_id,run_id,seq,type,payload,PRIMARY KEY(run_id,seq));
    CREATE TABLE jobs(id PRIMARY KEY,project_id,run_id,case_id,unique_key UNIQUE,role,
      status DEFAULT 'queued',attempt,document,result,result_hash,fencing_token INTEGER DEFAULT 1,
      worker_id,lease_until,started_at,finished_at,available_at DEFAULT '1970-01-01T00:00:00.000Z');
    CREATE TABLE steps(id,project_id,run_id,task_id,action_id,seq,document);
    CREATE TABLE action_intents(id PRIMARY KEY,project_id,run_id,task_id,auth_session_id,tool_call,outcome,execution_state,fencing_token);
  `);
  db.exec(migration);
  const addCaseRow = (definition) =>
    db
      .prepare(
        'INSERT OR REPLACE INTO run_cases(id,project_id,run_id,document) VALUES(?,?,?,?)',
      )
      .run(
        definition.id,
        definition.projectId,
        definition.runId,
        JSON.stringify(definition),
      );
  const addJobRow = (id, caseId, projectId, runId) =>
    db
      .prepare(
        'INSERT OR IGNORE INTO jobs(id,project_id,run_id,case_id) VALUES(?,?,?,?)',
      )
      .run(id, projectId, runId, caseId);
  const insertIntent = ({
    id = randomUUID(),
    taskId = randomUUID(),
    caseId,
    projectId = run.projectId,
    runId = run.id,
    name = 'click',
    kind = 'save',
    outcome = 'unknown',
  }) => {
    addJobRow(taskId, caseId, projectId, runId);
    db.prepare(
      'INSERT INTO action_intents(id,project_id,run_id,task_id,auth_session_id,tool_call,outcome,business_write_kind) VALUES(?,?,?,?,?,?,?,?)',
    ).run(
      id,
      projectId,
      runId,
      taskId,
      null,
      JSON.stringify({ name }),
      outcome,
      kind,
    );
    return id;
  };
  const addFindingRow = (
    finding,
    source,
    caseIds = [source.id],
    metadata = {},
  ) =>
    db
      .prepare(
        'INSERT INTO findings(id,project_id,run_id,case_id,document) VALUES(?,?,?,?,?)',
      )
      .run(
        finding,
        source.projectId,
        source.runId,
        source.id,
        JSON.stringify({ caseIds, ...metadata }),
      );
  const original = client.query.bind(client);
  client.query = async (sql, params = []) => {
    if (!writeHoldQuery(sql)) return original(sql, params);
    for (const c of state.cases.values()) addCaseRow(c);
    const sqlite = sql
      .replace(
        /=ANY\((\$[234])::uuid\[\]\)/g,
        ' IN (SELECT value FROM json_each($1))',
      )
      .replaceAll(
        "document ? 'retestOf'",
        "json_type(document,'$.retestOf') IS NOT NULL",
      )
      .replaceAll('::uuid[]', '')
      .replaceAll('::text', '')
      .replaceAll('jsonb_typeof(', 'json_type(')
      .replaceAll('::jsonb', '')
      .replaceAll('jsonb_array_elements(', 'json_each(')
      .replaceAll(
        'ret.value->>',
        "(CASE WHEN ret.type='object' THEN ret.value ELSE '{}' END)->>",
      )
      .replaceAll(
        /(f|child)\.document->'caseIds' \? c\.id/g,
        "EXISTS (SELECT 1 FROM json_each($1.document,'$.caseIds') WHERE CASE WHEN json_type($1.document,'$.caseIds')='object' THEN key=c.id ELSE type='text' AND value=c.id END)",
      );
    const keys = Object.fromEntries(
      params.map((value, index) => [
        String(index + 1),
        Array.isArray(value) ? JSON.stringify(value) : value,
      ]),
    );
    return rows(db.prepare(sqlite).all(keys));
  };
  return { ...fixture, db, addCaseRow, insertIntent, addFindingRow };
}

test('only classified pending/unknown affects the owning case and its Finding (legacy ignored)', async (t) => {
  const f = writeLedger(t);
  const a = f.addCase('not_run').definition;
  const b = f.addCase('not_run').definition;
  const aFinding = randomUUID();
  const bFinding = randomUUID();
  f.addFindingRow(aFinding, a);
  f.addFindingRow(bFinding, b);
  for (const outcome of ['failed', 'cancelled', 'pending', 'unknown'])
    f.insertIntent({ caseId: a.id, kind: null, outcome });
  for (const outcome of ['failed', 'cancelled', 'succeeded'])
    f.insertIntent({ caseId: a.id, outcome });
  assert.equal((await readCaseWriteHolds(f.client, f.run)).size, 0);
  assert.equal(
    (await readFindingWriteHolds(f.client, f.run, [aFinding])).size,
    0,
  );
  const pending = f.insertIntent({
    caseId: a.id,
    outcome: 'pending',
    name: 'press',
    kind: 'send',
  });
  f.insertIntent({ caseId: a.id, projectId: randomUUID() });
  const holds = await readCaseWriteHolds(f.client, f.run);
  assert.deepEqual([...holds.keys()], [a.id]);
  assert.equal(holds.get(a.id).pending.toolName, 'press');
  assert.equal(holds.get(a.id).pending.kind, 'send');
  assert.equal((await readCaseWriteHolds(f.client, f.run, [b.id])).size, 0);
  assert.deepEqual(
    [
      ...(await readFindingWriteHolds(f.client, f.run, [
        aFinding,
        bFinding,
      ]).then((map) => map.keys())),
    ],
    [aFinding],
  );
  f.db
    .prepare("UPDATE action_intents SET outcome='unknown' WHERE id=?")
    .run(pending);
  assert.equal(
    (await readCaseWriteHolds(f.client, f.run)).get(a.id).unknown.kind,
    'send',
  );
});

function grantFixture(t, extraNodes = []) {
  const f = writeLedger(t);
  const { run, coordinator, client, db } = f;
  const steps = new Map();
  const intents = new Map();
  const settled = [];
  let reservations = 0;
  coordinator.validateLease = async (_client, _scope, proof) => ({
    run,
    job: f.state.jobs.get(proof.taskId),
  });
  coordinator.reserve = async () => ({
    id: randomUUID(),
    count: ++reservations,
  });
  coordinator.settleIn = async (...params) => settled.push(params.at(-1));
  const snapshot = {
    snapshotId: randomUUID(),
    pageId: randomUUID(),
    displayUrl: run.targetUrl,
    frameIds: [
      ...new Set(['main', ...extraNodes.map(({ frameId }) => frameId)]),
    ],
    redacted: true,
    nodes: [
      ...['保存', '查询'].map((name, index) => ({
        nodeId: `button_${index}`,
        frameId: 'main',
        role: 'button',
        name,
        text: name,
        visible: true,
        enabled: true,
        inputType: 'button',
      })),
      ...extraNodes,
    ],
  };
  const original = client.query.bind(client);
  client.query = async (sql, params = []) => {
    if (
      sql.includes("SELECT document->>'retestOf' AS finding_id FROM run_cases")
    ) {
      const [projectId, runId, caseId] = params;
      const c = f.state.cases.get(caseId);
      return rows(
        c?.projectId === projectId && c.runId === runId
          ? [{ finding_id: c.retestOf ?? null }]
          : [],
      );
    }
    if (sql.startsWith('SELECT document FROM run_cases WHERE id=$1'))
      return rows([{ document: f.state.cases.get(params[0]) }]);
    if (sql.includes('SELECT document FROM page_snapshots'))
      return rows([{ document: snapshot }]);
    if (sql.includes('SELECT document,auth_session_id FROM page_snapshots'))
      return rows([{ document: snapshot, auth_session_id: null }]);
    if (sql.includes('SELECT i.result_hash FROM action_intents'))
      return rows([
        {
          result_hash: hashPayload({
            status: 'succeeded',
            snapshot,
            evidence: [],
          }),
        },
      ]);
    if (sql.includes('SELECT count(*)::integer n FROM action_intents'))
      return rows([
        {
          n: [...intents.values()].filter((i) => i.task_id === params[1])
            .length,
        },
      ]);
    if (sql.includes('SELECT COALESCE(max(seq)'))
      return rows([{ n: steps.size + 1 }]);
    if (sql.startsWith('INSERT INTO action_intents(')) {
      const [
        id,
        projectId,
        runId,
        taskId,
        fence,
        ,
        reservation_id,
        tool_call,
        kind,
      ] = params;
      const caseId = f.state.jobs.get(taskId).case_id;
      f.insertIntent({
        id,
        projectId,
        runId,
        taskId,
        caseId,
        name: tool_call.name,
        kind,
        outcome: 'pending',
      });
      intents.set(id, {
        id,
        task_id: taskId,
        fencing_token: String(fence),
        reservation_id,
        tool_call,
        outcome: 'pending',
        business_write_kind: kind,
      });
      return rows();
    }
    if (sql.startsWith('INSERT INTO steps(')) {
      const [id, projectId, runId, taskId, , actionId, seq, step] = params;
      steps.set(id, { step, actionId });
      db.prepare('INSERT INTO steps VALUES(?,?,?,?,?,?,?)').run(
        id,
        projectId,
        runId,
        taskId,
        actionId,
        seq,
        JSON.stringify(step),
      );
      return rows();
    }
    if (sql.includes('SELECT a.id AS action_id,s.id AS step_id')) {
      const [, , taskId, selectedId] = params;
      const actionIntent = sql.includes('WHERE a.id=$4')
        ? intents.get(selectedId)
        : null;
      const ownedStep = actionIntent
        ? [...steps.entries()].find(
            ([, value]) => value.actionId === actionIntent.id,
          )
        : steps.get(selectedId)
          ? [selectedId, steps.get(selectedId)]
          : null;
      if (!ownedStep) return rows();
      const [stepId, { step, actionId }] = ownedStep;
      return rows([
        {
          action_id: actionId,
          step_id: stepId,
          run_id: run.id,
          task_id: taskId,
          case_id: step.caseId,
          document: step,
          seq: step.seq,
          tool_call: intents.get(actionId).tool_call,
          context_version: run.contextVersion,
        },
      ]);
    }
    if (sql.startsWith('SELECT * FROM action_intents WHERE id=$1'))
      return rows([intents.get(params[0])]);
    if (sql.startsWith('SELECT document FROM steps WHERE id=$1'))
      return rows([{ document: steps.get(params[0]).step }]);
    if (sql.startsWith('SELECT id FROM artifacts WHERE')) return rows();
    if (sql.startsWith('UPDATE action_intents SET outcome=$2')) {
      const [id, outcome, result_hash, noWrite] = params;
      Object.assign(intents.get(id), {
        outcome,
        result_hash,
        ...(noWrite === true ? { write_observation: 'none_observed' } : {}),
      });
      db.prepare('UPDATE action_intents SET outcome=? WHERE id=?').run(
        outcome,
        id,
      );
      return rows();
    }
    if (sql.startsWith('UPDATE steps SET document=$2')) {
      const [id, step] = params;
      steps.get(id).step = step;
      db.prepare('UPDATE steps SET document=? WHERE id=?').run(
        JSON.stringify(step),
        id,
      );
      return rows();
    }
    return original(sql, params);
  };
  const forCase = (
    definition = f.addCase('not_run').definition,
    options = {},
  ) => {
    const job = f.addJob(definition?.id ?? null, {
      status: 'running',
      ...options,
    });
    const proof = {
      taskId: job.id,
      fencingToken: 1,
      leaseToken: 'test',
      contextVersion: run.contextVersion,
    };
    const scope = { projectId: run.projectId, workerId: job.worker_id };
    const activate = (index, key) =>
      coordinator.grantAction(scope, proof, {
        name: key ? 'press' : 'click',
        args: {
          target: {
            snapshotId: snapshot.snapshotId,
            pageId: snapshot.pageId,
            nodeId: snapshot.nodes[index].nodeId,
          },
          ...(key ? { key } : {}),
        },
      });
    return {
      definition,
      job,
      proof,
      scope,
      activate,
      save: () => activate(0),
      query: () => activate(1),
      record: (grant, outcome, code, noDispatch, observation = null) =>
        coordinator.recordAction(
          scope,
          proof,
          grant,
          outcome,
          observation,
          [],
          code,
          noDispatch,
        ),
    };
  };
  return {
    ...f,
    steps,
    intents,
    forCase,
    settled,
    reservations: () => reservations,
  };
}

test('ordinary clicks can fail and eight different cases can hold in-flight Saves without blocking siblings', async (t) => {
  const f = grantFixture(t);
  const a = f.forCase();
  const ordinary = await a.query();
  assert.equal(ordinary.businessWriteKind, undefined);
  await a.record(ordinary, 'failed', 'BROWSER_UNAVAILABLE');
  assert.equal(f.intents.get(ordinary.id).outcome, 'failed');
  assert.equal((await readCaseWriteHolds(f.client, f.run)).size, 0);

  const save = await a.save();
  assert.equal(save.businessWriteKind, 'save');
  assert.equal(f.intents.get(save.id).business_write_kind, 'save');
  await assert.rejects(f.forCase(a.definition).save, {
    code: 'ACTION_WRITE_PENDING',
  });
  const siblings = [];
  for (let i = 0; i < 7; i++) {
    const lane = f.forCase();
    const grant = await lane.save();
    assert.equal(grant.businessWriteKind, 'save');
    siblings.push({ lane, grant });
  }
  assert.equal((await readCaseWriteHolds(f.client, f.run)).size, 8);
  assert.equal(f.reservations(), 9); // one ordinary click and eight Saves
  await a.record(save, 'failed', 'BROWSER_UNAVAILABLE');
  assert.equal(f.steps.get(save.step.id).step.status, 'unknown');
  assert.match(f.steps.get(save.step.id).step.summary, /需人工核对/);
  assert.equal(f.intents.get(save.id).outcome, 'unknown');
  assert.equal(f.settled.at(-1), 'unknown');
  assert.deepEqual(
    (await readCaseWriteHolds(f.client, f.run)).get(a.definition.id).unknown,
    {
      taskId: a.job.id,
      stepId: save.step.id,
      seq: save.step.seq,
      toolName: 'click',
      kind: 'save',
      sourceRunId: f.run.id,
      sourceCaseId: a.definition.id,
    },
  );
  await assert.rejects(a.save, { code: 'ACTION_OUTCOME_UNKNOWN' });
  await a.query(); // same case can still do non-writing inspection
  for (const { lane, grant } of siblings) {
    await lane.record(grant, 'succeeded');
    assert.ok(await lane.save());
  }
});

test('only trusted pre-dispatch evidence makes a classified cancellation safe; HTTP cannot attest it', async (t) => {
  const f = grantFixture(t);
  const a = f.forCase();
  const safe = await a.save();
  await a.record(safe, 'cancelled', 'CANCELLED', true);
  assert.equal(f.intents.get(safe.id).outcome, 'cancelled');
  assert.equal((await readCaseWriteHolds(f.client, f.run)).size, 0);
  const dispatched = await a.save();
  const settle = (outcome) =>
    f.coordinator.recordHttpAction(a.scope, a.proof, dispatched.step.id, {
      outcome,
      summary: 'raw caller summary',
      evidenceRefs: [],
      resultHash: 'a'.repeat(64),
    });
  assert.equal(await settle('cancelled'), dispatched.id);
  assert.equal(
    await settle('cancelled'),
    dispatched.id,
    'same response is idempotent',
  );
  assert.equal(f.intents.get(dispatched.id).outcome, 'unknown');
  assert.ok(!JSON.stringify(f.state.events).includes('raw caller summary'));
  await assert.rejects(settle('succeeded'), { code: 'IDEMPOTENCY_CONFLICT' });
});

test('the persisted grant and settlement follow the corrected caption and native POST classification', async (t) => {
  const post = { inputType: 'submit', isDangerousMutation: true };
  const samples = [
    ['✓ 保存', 'save'],
    ['💾 Save', 'save'],
    ['Validate & Submit', 'submit'],
    ['批量删除', 'delete'],
    ['查看后保存', 'save', post],
    ['查询并批量删除', 'delete', post],
    ['Search orders then delete selected', 'delete', post],
    ['查询订单然后删除选中项', 'delete', post],
    ['View audit and delete history', null, post],
    ['筛选', null, post],
    ['Apply filters', null, post],
    ['检索订单', null, post],
    ['高级查询', null, post],
    ['Advanced Search', null, post],
    ['Details', null, post],
    ['展开详情', null, post],
    ['下一页 ›', null, post],
    ['第 2 页', null, post],
    ['2', null, { ...post, name: 'Page 2', ariaPageNumber: '2' }],
    ['2', null, { ...post, name: '第 2 页', ariaPageNumber: '2' }],
    ['2', 'submit', { ...post, name: 'Page 2', text: '', value: '2' }],
    ['2', 'submit', { ...post, name: 'Page 8', ariaPageNumber: '8' }],
    ['发布管理', null, { role: 'link', href: 'https://fixture.test/releases' }],
    [
      '保存的查询',
      null,
      { role: 'link', href: 'https://fixture.test/queries' },
    ],
    ['发布历史（3条）', 'update', post],
    ['删除菜单', 'delete'],
    ['删除历史记录', 'delete'],
    [
      '提交查询结果',
      'submit',
      { inputType: 'submit', isDangerousMutation: true },
    ],
    ['保 存', 'save'],
    ['确 定', 'confirm'],
    ['Save&Close', 'save'],
    ['Confirm: delete order', 'delete'],
    ['✓', 'save', { name: 'Save' }],
    ['查看删除历史记录', null],
    ['执行查询', null, { inputType: 'submit', isDangerousMutation: true }],
    ['查询订单', null, { inputType: 'submit', isDangerousMutation: true }],
    ['下一页', null, { inputType: 'submit', isDangerousMutation: true }],
    [
      '查看详情',
      'delete',
      {
        name: 'Delete details',
        inputType: 'submit',
        isDangerousMutation: true,
      },
    ],
    ['发布历史记录 3', null, { name: '发布历史记录' }],
    [
      '启用通知',
      'update',
      { role: 'switch', inputType: 'submit', isDangerousMutation: true },
    ],
    [
      'Continue',
      'submit',
      { role: 'link', inputType: 'submit', isDangerousMutation: true },
    ],
  ];
  const nodes = samples.map(([text, _kind, extra], index) => ({
    nodeId: `control_${index}`,
    frameId: 'main',
    role: 'button',
    name: text,
    text,
    visible: true,
    enabled: true,
    inputType: 'button',
    ...extra,
  }));
  const switchIndex = samples.length - 2;
  const linkIndex = samples.length - 1;
  for (const index of [switchIndex, linkIndex])
    nodes.push({
      nodeId: `field_${index}`,
      frameId: 'main',
      role: 'textbox',
      name: 'value',
      text: '',
      visible: true,
      enabled: true,
      inputType: 'text',
      enterButtonNodeId: nodes[index].nodeId,
      nativeImplicitSubmitNodeId: nodes[index].nodeId,
    });
  const f = grantFixture(t, nodes);
  const classified = [];
  for (const [index, [text, kind]] of samples.entries()) {
    const lane = f.forCase();
    const grant = await lane.activate(index + 2);
    const actual = grant.businessWriteKind ?? null;
    classified[index] = actual;
    const acceptedKinds =
      index === switchIndex
        ? ['update', 'submit']
        : text === 'Confirm: delete order'
          ? ['delete', 'confirm']
          : [kind];
    assert.ok(acceptedKinds.includes(actual), `${text}: ${actual}`);
    assert.equal(f.intents.get(grant.id).business_write_kind, actual, text);
    await lane.record(grant, 'failed', 'BROWSER_UNAVAILABLE');
    assert.equal(
      f.intents.get(grant.id).outcome,
      kind ? 'unknown' : 'failed',
      text,
    );
    if (kind)
      await assert.rejects(lane.activate.bind(lane, index + 2), {
        code: 'ACTION_OUTCOME_UNKNOWN',
      });
    else assert.ok(await lane.activate(index + 2));
  }
  for (const [offset, button] of [switchIndex, linkIndex].entries()) {
    const lane = f.forCase();
    const grant = await lane.activate(samples.length + offset + 2, 'Enter');
    assert.equal(grant.businessWriteKind, classified[button]);
    await lane.record(grant, 'cancelled', 'USER_CANCELLED');
    assert.equal(f.intents.get(grant.id).outcome, 'unknown');
    await assert.rejects(lane.activate.bind(lane, button + 2), {
      code: 'ACTION_OUTCOME_UNKNOWN',
    });
  }
});

test('v6-E: post-auth captions and credential tails do not reach the page_snapshots INSERT', async (t) => {
  const f = grantFixture(t);
  const lane = f.forCase();
  const grant = await lane.query();
  const page = new EventEmitter();
  const browserContext = new EventEmitter();
  browserContext.close = async () => {};
  const session = new BrowserSessionImpl(
    randomUUID(),
    { projectId: f.run.projectId, runId: f.run.id, taskId: lane.job.id },
    browserContext,
    page,
    randomUUID(),
  );
  t.after(() => session.close());
  const saved = 'fictional saved caption value +';
  session.rememberAuthenticationValue(saved);
  const raw = {
    snapshotId: randomUUID(),
    pageId: session.activePageId,
    frameIds: ['main'],
    displayUrl: f.run.targetUrl,
    title: 'Orders',
    responseStatus: 200,
    capturedAt: '2026-10-01T00:00:00.000Z',
    stateVersion: 1,
    viewport: { width: 800, height: 600 },
    nodes: [
      {
        nodeId: 'opaque-control',
        frameId: 'main',
        role: 'button',
        name: `凭证提示 ${saved}`,
        text: `✓ ${saved}`,
        visible: true,
        enabled: true,
        bounds: { left: 0, top: 0, width: 50, height: 20 },
        activationLabel: `保存 ${saved}`,
        activationLabels: [
          `保存 ${encodeURIComponent(saved)}`,
          '保存 access_token: “fictional alpha beta”，已核对订单',
          '查询\0\ud83d 订单🚀',
        ],
      },
    ],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  };
  session.currentSnapshot = raw;
  const inserts = [];
  const original = f.client.query.bind(f.client);
  f.client.query = async (sql, params = []) => {
    if (
      sql ===
      'INSERT INTO page_snapshots(id,project_id,run_id,task_id,document) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING'
    ) {
      assert.deepEqual(params.slice(0, 4), [
        raw.snapshotId,
        f.run.projectId,
        f.run.id,
        lane.job.id,
      ]);
      inserts.push(structuredClone(params[4]));
      return rows();
    }
    return original(sql, params);
  };
  await lane.record(
    grant,
    'succeeded',
    null,
    undefined,
    await session.getSnapshot(),
  );
  assert.equal(inserts.length, 1);
  const serialized = JSON.stringify(inserts[0]);
  assert.ok(!serialized.includes(saved));
  assert.ok(!serialized.includes(encodeURIComponent(saved)));
  assert.doesNotMatch(serialized, /fictional alpha beta|\\u0000|\\ud83d/u);
  assert.match(serialized, /查询�� 订单🚀/u);
  assert.match(serialized, /已核对订单/);
  assert.equal(f.intents.get(grant.id).outcome, 'succeeded');
});

test('a no-case refusal references the owned activation without copying its label or values', async (t) => {
  const button = {
    nodeId: 'original_submit',
    frameId: 'main',
    visible: true,
    enabled: true,
    role: 'button',
    name: 'Save 访问凭证：“fixture words”',
    text: '✓ Save',
    inputType: 'submit',
    isDangerousMutation: true,
    href: 'https://fixture.test/private?token=raw-href',
  };
  const field = {
    nodeId: 'search',
    frameId: 'main',
    visible: true,
    enabled: true,
    role: 'searchbox',
    name: 'Search',
    text: '',
    inputType: 'search',
    value: 'private-field-value',
    enterButtonNodeId: button.nodeId,
  };
  const f = grantFixture(t, [
    button,
    field,
    {
      ...field,
      nodeId: 'native_field',
      enterButtonNodeId: 'button_1', // policy equivalent can differ from the actual native default
      nativeImplicitSubmitNodeId: button.nodeId,
    },
  ]);
  const explorer = f.forCase(null, { role: 'explorer', stage: 'explore' });
  let refused;
  for (const activate of [
    () => explorer.activate(2),
    () => explorer.activate(4, 'Enter'),
  ]) {
    await assert.rejects(activate, (error) => {
      assert.equal(error.code, 'BUSINESS_WRITE_REQUIRES_CASE');
      assert.equal(error.denial, undefined);
      const { snapshotId, pageRef } = error.writeRefusal;
      assert.match(snapshotId, /^[a-f0-9-]{36}$/);
      assert.match(pageRef, /^page:[a-f0-9]{24}$/);
      assert.deepEqual(error.writeRefusal, {
        snapshotId,
        pageRef,
        frameIndex: 0,
        controlIndex: 3,
        kind: 'save',
        controlType: 'submit',
      });
      refused ??= error.writeRefusal;
      assert.deepEqual(
        error.writeRefusal,
        refused,
        'direct click and native Enter refer to the same owned control',
      );
      assert.doesNotMatch(
        JSON.stringify(error),
        /访问凭证|fixture words|raw-href|private-field-value|original_submit/,
      );
      return true;
    });
  }
  assert.equal(f.reservations(), 0);
  assert.equal(f.intents.size, 0);
  assert.equal(f.steps.size, 0);
  assert.equal(
    (await explorer.activate(3, 'Enter')).businessWriteKind,
    undefined,
  );
  assert.equal((await explorer.query()).businessWriteKind, undefined);
});

test('a derived retest cannot receive a write grant when its source case is held; another finding still can', async (t) => {
  const f = grantFixture(t);
  const a = f.forCase();
  const b = f.forCase();
  const makeSource = () => ({
    id: randomUUID(),
    projectId: f.run.projectId,
    runId: randomUUID(),
  });
  const source = makeSource();
  const unrelatedCase = { ...source, id: randomUUID() };
  const linked = randomUUID();
  const unheld = randomUUID();
  f.addCaseRow(source);
  f.addCaseRow(unrelatedCase);
  f.addFindingRow(linked, source);
  f.addFindingRow(unheld, unrelatedCase);
  a.definition.retestOf = linked;
  b.definition.retestOf = unheld;
  f.insertIntent({ caseId: unrelatedCase.id, runId: source.runId, kind: null });
  f.insertIntent({ caseId: source.id, runId: source.runId });
  await assert.rejects(a.save, { code: 'ACTION_OUTCOME_UNKNOWN' });
  assert.ok(await b.save());
});

test('a prior retest of a merged alias holds future grants of the same canonical Finding only', async (t) => {
  const f = grantFixture(t);
  const sourceRun = randomUUID();
  const priorRun = randomUUID();
  const sourceCase = () => ({
    id: randomUUID(),
    projectId: f.run.projectId,
    runId: sourceRun,
  });
  const primary = sourceCase();
  const aliasCase = sourceCase();
  const unrelated = sourceCase();
  for (const c of [primary, aliasCase, unrelated]) f.addCaseRow(c);
  const canonical = randomUUID();
  const alias = randomUUID();
  const other = randomUUID();
  f.addFindingRow(canonical, primary, [primary.id, aliasCase.id]);
  f.addFindingRow(alias, aliasCase, [aliasCase.id], {
    duplicateOf: canonical,
    triageDisposition: 'duplicate',
  });
  f.addFindingRow(other, unrelated);
  const olderRetest = {
    id: randomUUID(),
    projectId: f.run.projectId,
    runId: priorRun,
    retestOf: alias,
  };
  f.addCaseRow(olderRetest);
  const intent = f.insertIntent({
    caseId: olderRetest.id,
    runId: priorRun,
    outcome: 'pending',
  });
  const lane = f.forCase();
  lane.definition.retestOf = canonical;
  const aliasLane = f.forCase();
  aliasLane.definition.retestOf = alias;
  const independent = f.forCase();
  independent.definition.retestOf = other;
  await assert.rejects(lane.save, { code: 'ACTION_WRITE_PENDING' });
  await assert.rejects(aliasLane.save, { code: 'ACTION_WRITE_PENDING' });
  assert.ok(await independent.save());
  assert.equal(
    (await readCaseWriteHolds(f.client, f.run, [lane.definition.id])).size,
    0,
    'the unrelated later/earlier retest ledger is not this case report',
  );
  f.db
    .prepare("UPDATE action_intents SET outcome='unknown' WHERE id=?")
    .run(intent);
  await assert.rejects(lane.save, { code: 'ACTION_OUTCOME_UNKNOWN' });
  await assert.rejects(aliasLane.save, { code: 'ACTION_OUTCOME_UNKNOWN' });
  assert.ok(await lane.query());
  // The dedicated no-link safety constraint remains, but does not attribute
  // a source write to the unlinked technical check or alter its result.
  f.run.effectiveConfig.taskIntent = 'reproduce';
  f.run.effectiveConfig.retestFindingIds = [canonical];
  const technical = f.forCase();
  assert.equal(
    (
      await readCaseWriteHolds(
        f.client,
        f.run,
        [technical.definition.id],
        'decision',
      )
    ).size,
    0,
  );
  assert.equal(
    (
      await readCaseWriteHolds(
        f.client,
        f.run,
        [technical.definition.id],
        'admission',
      )
    ).size,
    1,
  );
  await assert.rejects(technical.save, { code: 'ACTION_OUTCOME_UNKNOWN' });
  assert.ok(await technical.query());
});

test('a recurrence retest cannot bypass the held peer of its corroborated source Finding', async (t) => {
  const f = grantFixture(t);
  const makeCase = (retestOf) => ({
    id: randomUUID(),
    projectId: f.run.projectId,
    runId: randomUUID(),
    ...(retestOf ? { retestOf } : {}),
  });
  const original = randomUUID();
  const recurrence = randomUUID();
  const unrelated = randomUUID();
  const origin = makeCase();
  const pastRetest = makeCase(original);
  const heldPeer = makeCase(original);
  const unrelatedCase = makeCase();
  for (const row of [origin, pastRetest, heldPeer, unrelatedCase])
    f.addCaseRow(row);
  f.addFindingRow(original, origin);
  f.addFindingRow(recurrence, pastRetest, [pastRetest.id], {
    recurrenceOf: original,
  });
  f.addFindingRow(unrelated, unrelatedCase, [unrelatedCase.id], {
    recurrenceOf: original,
  });
  const held = f.insertIntent({
    caseId: heldPeer.id,
    runId: heldPeer.runId,
    outcome: 'pending',
  });
  const linked = f.forCase();
  linked.definition.retestOf = recurrence;
  const ordinaryHistoricalLink = f.forCase();
  ordinaryHistoricalLink.definition.retestOf = unrelated;

  await assert.rejects(linked.save, { code: 'ACTION_WRITE_PENDING' });
  f.db
    .prepare("UPDATE action_intents SET outcome='unknown' WHERE id=?")
    .run(held);
  await assert.rejects(linked.save, { code: 'ACTION_OUTCOME_UNKNOWN' });
  assert.equal(
    (await readCaseWriteHolds(f.client, f.run, [linked.definition.id])).size,
    0,
  );
  assert.equal((await ordinaryHistoricalLink.save()).businessWriteKind, 'save');
});

test('a dedicated retest must bind a classified write to the frozen canonical group before its first Save', async (t) => {
  const f = grantFixture(t);
  const sourceRun = randomUUID();
  const c = { id: randomUUID(), projectId: f.run.projectId, runId: sourceRun };
  const canonical = randomUUID();
  const alias = randomUUID();
  const other = randomUUID();
  f.addCaseRow(c);
  f.addFindingRow(canonical, c);
  f.addFindingRow(alias, c, [c.id], { duplicateOf: canonical });
  f.addFindingRow(other, c);
  f.run.effectiveConfig.taskIntent = 'reproduce';
  f.run.effectiveConfig.retestFindingIds = [alias];
  const testCase = f.forCase();
  const before = f.reservations();
  for (const link of [undefined, randomUUID(), other]) {
    testCase.definition.retestOf = link;
    await assert.rejects(
      testCase.save,
      (error) =>
        error.code === 'BUSINESS_WRITE_REQUIRES_RETEST_LINK' &&
        /没有关联到点名/.test(error.message),
    );
  }
  assert.equal(f.reservations(), before);
  assert.ok(await testCase.query());
  testCase.definition.retestOf = canonical;
  const write = await testCase.save();
  assert.equal(write.businessWriteKind, 'save');
  await testCase.record(write, 'failed', 'ACTION_TIMEOUT');
  const next = f.forCase();
  next.definition.retestOf = alias;
  await assert.rejects(next.save, { code: 'ACTION_OUTCOME_UNKNOWN' });
});

test('a case-less explorer can inspect but never obtain a classified business write in either flow or dedicated retest', async (t) => {
  const f = grantFixture(t);
  const explorer = f.forCase(null, { role: 'explorer', stage: 'explore' });
  for (const intent of ['reproduce', 'flow']) {
    f.run.effectiveConfig.taskIntent = intent;
    f.run.effectiveConfig.retestFindingIds = [randomUUID()];
    const before = f.reservations();
    await assert.rejects(
      explorer.save,
      (error) =>
        error.code === 'BUSINESS_WRITE_REQUIRES_CASE' &&
        /先规划用例/.test(error.message),
    );
    assert.equal(f.reservations(), before);
    assert.ok(await explorer.query());
  }
});

test('merged finding holds stop both initial dispatch and an already leased reproduction, not an unrelated finding', async (t) => {
  const f = grantFixture(t);
  const primary = f.addCase('issue_found');
  const mergedOccurrence = f.addCase('blocked');
  const other = f.addCase('issue_found');
  const finding = f.addFinding(primary);
  const clear = f.addFinding(other);
  f.addFindingRow(finding.id, primary.definition, [
    primary.definition.id,
    mergedOccurrence.definition.id,
  ]);
  f.addFindingRow(clear.id, other.definition);
  f.insertIntent({ caseId: mergedOccurrence.definition.id });
  assert.equal(
    (await readCaseWriteHolds(f.client, f.run, [primary.definition.id])).size,
    0,
  );
  assert.equal(
    await f.coordinator.enqueueReproductions(f.client, f.run, [
      ...f.state.jobs.values(),
    ]),
    1,
  );
  assert.deepEqual(
    f.state.enqueued.map((job) => job.result.findingId),
    [clear.id],
  );
  const alreadyLeased = f.forCase(primary.definition, {
    role: 'reproducer',
    stage: 'reproduce',
    result: { findingId: finding.id },
  });
  await assert.rejects(alreadyLeased.save, { code: 'ACTION_OUTCOME_UNKNOWN' });
  assert.equal(f.reservations(), 0);
  assert.ok(await alreadyLeased.query());
});

test('pending reproduction admission reports only the deferred Finding and spends no slot for it', async (t) => {
  const f = writeLedger(t);
  const a = f.addCase('issue_found');
  const b = f.addCase('issue_found');
  const held = f.addFinding(a);
  const clear = f.addFinding(b);
  f.addFindingRow(held.id, a.definition);
  f.addFindingRow(clear.id, b.definition);
  const pending = f.insertIntent({
    caseId: a.definition.id,
    outcome: 'pending',
  });
  const waiting = new Set();
  assert.equal(
    await f.coordinator.enqueueReproductions(
      f.client,
      f.run,
      [...f.state.jobs.values()],
      undefined,
      undefined,
      waiting,
    ),
    1,
  );
  assert.deepEqual([...waiting], [held.id]);
  assert.equal(f.state.budget.reserved.reproductions, 1);
  f.db
    .prepare("UPDATE action_intents SET outcome='succeeded' WHERE id=?")
    .run(pending);
  const later = new Set();
  assert.equal(
    await f.coordinator.enqueueReproductions(
      f.client,
      f.run,
      [...f.state.jobs.values()],
      undefined,
      undefined,
      later,
    ),
    1,
  );
  assert.deepEqual([...later], []);
  assert.equal(f.state.budget.reserved.reproductions, 2);
  assert.deepEqual(
    f.state.enqueued.map((job) => job.result.findingId),
    [clear.id, held.id],
  );
});

test('a read-only linked case waits before reproduction without reserving budget or delaying an unrelated candidate', async (t) => {
  const f = writeLedger(t);
  f.run.effectiveConfig.actionPolicy = 'non_submitting';
  const original = randomUUID();
  const sourceRun = randomUUID();
  const source = {
    id: randomUUID(),
    projectId: f.run.projectId,
    runId: sourceRun,
  };
  const peer = {
    ...source,
    id: randomUUID(),
    runId: randomUUID(),
    retestOf: original,
  };
  f.addCaseRow(source);
  f.addCaseRow(peer);
  f.addFindingRow(original, source);
  const linked = f.addCase('issue_found', { retestOf: original });
  const independent = f.addCase('issue_found');
  const recurrence = f.addFinding(linked);
  const clear = f.addFinding(independent);
  f.addFindingRow(recurrence.id, linked.definition);
  f.addFindingRow(clear.id, independent.definition);
  const pending = f.insertIntent({
    caseId: peer.id,
    runId: peer.runId,
    outcome: 'pending',
  });
  const waiting = new Set();
  const enqueue = () =>
    f.coordinator.enqueueReproductions(
      f.client,
      f.run,
      [...f.state.jobs.values()],
      undefined,
      undefined,
      waiting,
    );
  assert.equal(await enqueue(), 1);
  assert.deepEqual([...waiting], [recurrence.id]);
  assert.equal(f.state.budget.reserved.reproductions, 1);
  assert.deepEqual(
    f.state.enqueued.map((job) => job.result.findingId),
    [clear.id],
  );
  f.db
    .prepare("UPDATE action_intents SET outcome='succeeded' WHERE id=?")
    .run(pending);
  waiting.clear();
  assert.equal(await enqueue(), 1);
  assert.equal(waiting.size, 0);
  assert.deepEqual(
    f.state.enqueued.map((job) => job.result.findingId),
    [clear.id, recurrence.id],
  );
});

test('first, retried and automatic reproduction skip only held case budgets/jobs', async (t) => {
  for (const mode of ['first', 'retry', 'automatic']) {
    const f = writeLedger(t);
    const a = f.addCase('issue_found');
    const b = f.addCase('issue_found');
    const heldFinding = f.addFinding(a);
    const clear = f.addFinding(b);
    f.manager.status = 'succeeded';
    const retry =
      mode === 'retry'
        ? f.addJob(a.definition.id, {
            role: 'reproducer',
            stage: 'reproduce',
            status: 'interrupted',
            result: { findingId: heldFinding.id },
          })
        : null;
    f.insertIntent({
      caseId: a.definition.id,
      ...(retry ? { taskId: retry.id } : {}),
    });
    const jobs = [...f.state.jobs.values()];
    if (mode === 'first') {
      assert.equal(
        await f.coordinator.enqueueReproductions(f.client, f.run, jobs),
        1,
      );
    } else if (retry) {
      assert.equal(
        await f.coordinator.enqueueReproductions(
          f.client,
          f.run,
          jobs,
          undefined,
          {
            sourceTaskId: retry.id,
            findingId: heldFinding.id,
            caseId: a.definition.id,
            probe: true,
          },
        ),
        0,
      );
      assert.equal(f.state.enqueued.length, 0);
      assert.equal(f.state.budget.reserved.reproductions ?? 0, 0);
      assert.equal(
        await f.coordinator.enqueueReproductions(f.client, f.run, jobs),
        1,
      );
    } else {
      f.state.session.status = 'finalizing';
      f.state.session.planningStopped = true;
      await f.agent.advance(f.client, f.run, jobs);
    }
    assert.deepEqual(
      f.state.enqueued
        .filter((job) => job.role === 'reproducer')
        .map((job) => job.result.findingId),
      [clear.id],
      mode,
    );
    assert.equal(f.state.budget.reserved.reproductions, 1, mode);
  }
});

// Keep jobs, leases, Findings and reproduction charges in SQLite too. The
// shared fixture supplies the initial documents and service authorization;
// the SQL below only translates dialect, not the retry/advance decisions.
function reproductionRetryFixture(
  t,
  { session = true, maxReproductions = 6, allowWrites = false } = {},
) {
  const f = writeLedger(t);
  const { db, client, run, state } = f;
  if (!allowWrites) run.effectiveConfig.actionPolicy = 'non_submitting';
  // By default leave room for an erroneous third attempt to be observable.
  run.effectiveConfig.budget.maxReproductions = maxReproductions;
  state.session.status = 'finalizing';
  state.session.planningStopped = true;
  let now = Date.parse(run.updatedAt);
  const timestamp = () => new Date(now).toISOString();
  db.function('clock_timestamp', timestamp);
  db.function('add_seconds', (at, seconds) =>
    new Date(Date.parse(at) + seconds * 1000).toISOString(),
  );
  db.function('actor_id', () => run.creatorId);
  // Transactions in this fixture are serial; only the claim SQL is under test.
  db.function('pg_try_advisory_xact_lock', (key) => {
    assert.equal(key, 741005);
    return 1;
  });
  db.exec(`
    CREATE TABLE projects(id PRIMARY KEY,deleted_at);
    CREATE TABLE runs(id PRIMARY KEY,project_id,status,phase,termination_reason,completion,version,updated_at,
      context_version INTEGER,execution_mode,effective_config,auth_profile_id,auth_profile_version,environment_id,event_seq DEFAULT 0,budget_used);
    CREATE TABLE task_leases(id,project_id,task_id,worker_id,fencing_token INTEGER,lease_until,token_hash,released_at,PRIMARY KEY(task_id,fencing_token));
    CREATE TABLE run_budgets(run_id PRIMARY KEY,project_id,limits,used,reserved,active_sample);
    CREATE TABLE budget_reservations(id PRIMARY KEY,project_id,run_id,task_id,request_id,fencing_token,kind,reserved,status,charged);
    CREATE TABLE input_requests(id,project_id,run_id,document,version);
    CREATE TABLE auth_otp_challenges(input_id,project_id,run_id,task_id,status,ciphertext,nonce,auth_tag,key_version);
    CREATE TABLE run_auth_scopes(project_id,run_id,auth_profile_id,auth_profile_version,context_version,auth_epoch,status);
    CREATE TABLE auth_execution_sessions(id,project_id,run_id,task_id,worker_id,fencing_token INTEGER,context_version,
      context_id,auth_profile_id,auth_profile_version,auth_epoch,purpose,status,activation_ticket_hash,
      activation_ticket_issued_at,expires_at,ended_at,end_reason);
    CREATE TABLE auth_profile_run_locks(id,auth_session_id,auth_profile_id,auth_epoch,project_id,run_id,status,phase,
      held_at,released_at,release_reason);
    CREATE UNIQUE INDEX one_fixture_lock ON auth_profile_run_locks(project_id,auth_profile_id) WHERE status='held';
    CREATE TABLE auth_profiles(id,project_id,version,deleted_at,revoked INTEGER);
    CREATE TABLE auth_profile_versions(auth_profile_id,project_id,version,document);
    CREATE TABLE auth_profile_login_breakers(project_id,auth_profile_id,auth_profile_version,reason_code,source_session_id,opened_at,cleared_at);
    CREATE TABLE verdicts(attempt_id,project_id,case_id);
    CREATE TABLE model_requests(project_id,task_id,reservation_id,status,redacted_diagnostic);
    CREATE TABLE model_profile_circuit_breakers(profile_id PRIMARY KEY,state DEFAULT 'closed',consecutive_failures INTEGER DEFAULT 0,trip_count INTEGER DEFAULT 0,opened_at,cooldown_until,probe_task_id,probe_lease_until,last_error_code,last_http_status,updated_at);
    CREATE TABLE run_model_outage_waits(project_id,run_id PRIMARY KEY,profile_id,waiting_since,exhausted_at,waited_seconds INTEGER DEFAULT 0,updated_at);
    CREATE TABLE page_snapshots(id,project_id,run_id,task_id,document,auth_session_id);
    CREATE TABLE run_messages(id,project_id,run_id,actor_id,created_at);
    CREATE TABLE audit_log(id INTEGER PRIMARY KEY,project_id,actor_id,action,object_id,result,redacted_summary,created_at DEFAULT (clock_timestamp()));
    CREATE TRIGGER advance_event_seq AFTER INSERT ON run_events BEGIN
      UPDATE runs SET event_seq=NEW.seq WHERE id=NEW.run_id AND project_id=NEW.project_id;
    END;
    -- No taskRecording is attached in these scenarios. A terminal job is
    -- not writable scratch space for a deferred retry.
    CREATE TRIGGER immutable_terminal_job BEFORE UPDATE ON jobs
      WHEN OLD.status IN ('succeeded','failed','cancelled','interrupted') BEGIN
        SELECT RAISE(ABORT, 'TERMINAL_TASK');
      END;
  `);
  db.prepare('INSERT INTO projects(id) VALUES(?)').run(run.projectId);
  db.prepare(
    `INSERT INTO runs(id,project_id,status,phase,termination_reason,completion,version,updated_at,context_version,execution_mode,effective_config)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    run.id,
    run.projectId,
    run.status,
    run.phase,
    run.terminationReason,
    run.completion,
    run.version,
    run.updatedAt,
    run.contextVersion,
    run.executionMode,
    JSON.stringify(run.effectiveConfig),
  );
  const writeSession = (document) =>
    db
      .prepare('INSERT OR REPLACE INTO run_sessions VALUES(?,?,?)')
      .run(run.projectId, run.id, JSON.stringify(document));
  if (session) writeSession(state.session);
  db.prepare(
    'INSERT INTO run_budgets(run_id,project_id,limits,used,reserved) VALUES(?,?,?,?,?)',
  ).run(
    run.id,
    run.projectId,
    JSON.stringify(state.budget.limits),
    JSON.stringify(state.budget.used),
    '{}',
  );
  const seedJob = (job, status = job.status) =>
    db
      .prepare(
        'INSERT INTO jobs(id,project_id,run_id,case_id,role,status,attempt,document,result,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        job.id,
        job.project_id,
        job.run_id,
        job.case_id,
        job.role,
        status,
        job.attempt,
        JSON.stringify({ ...job.document, status }),
        JSON.stringify(job.result),
        status === 'succeeded' ? timestamp() : null,
      );
  seedJob(f.manager, 'succeeded');
  const addFinding = (patch) => {
    const record = f.addCase('issue_found');
    const finding = f.addFinding(record, patch);
    const source = state.findings.get(finding.id);
    seedJob(state.jobs.get(source.original_task_id));
    f.addCaseRow(record.definition);
    db.prepare('INSERT INTO case_attempts VALUES(?,?,?,?,?,?,?,?)').run(
      source.original_attempt_id,
      run.projectId,
      run.id,
      source.case_id,
      source.original_task_id,
      'completed',
      timestamp(),
      timestamp(),
    );
    db.prepare(
      'INSERT INTO findings(id,project_id,run_id,case_id,original_attempt_id,document,status,version) VALUES(?,?,?,?,?,?,?,?)',
    ).run(
      finding.id,
      run.projectId,
      run.id,
      source.case_id,
      source.original_attempt_id,
      JSON.stringify(finding),
      finding.status,
      finding.version,
    );
    return finding;
  };

  const decode = (row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key,
        value === null
          ? null
          : [
                'document',
                'result',
                'limits',
                'used',
                'reserved',
                'active_sample',
                'sample',
                'redacted_summary',
                'effective_config',
              ].includes(key)
            ? JSON.parse(value)
            : [
                  'started_at',
                  'finished_at',
                  'lease_until',
                  'expires_at',
                  'now',
                ].includes(key)
              ? new Date(value)
              : [
                    'active',
                    'lease_active',
                    'expired',
                    'budget_closed',
                    'revoked',
                    'holder_running',
                    'blocked',
                  ].includes(key)
                ? Boolean(value)
                : value,
      ]),
    );
  const budget = () =>
    decode(
      db
        .prepare('SELECT used,reserved FROM run_budgets WHERE run_id=?')
        .get(run.id),
    );
  const sqlTrace = [];
  const skippedFindingLocks = new Set();
  const original = client.query.bind(client);
  client.query = async (sql, params = []) => {
    sqlTrace.push({ sql, params });
    if (
      skippedFindingLocks.has(params[2]) &&
      /^SELECT id,document FROM findings\b[\s\S]*\bFOR UPDATE\b/.test(sql)
    ) {
      // SQLite cannot model PG row locks. Exercise the real tick's skip
      // branch with only the locked read hidden, not the existence read.
      assert.match(sql, /FOR UPDATE SKIP LOCKED/u);
      return rows();
    }
    if (sql.includes('pg_advisory_xact_lock'))
      return rows([{ pg_advisory_xact_lock: null }]);
    if (sql.includes('ticket_at') && sql.includes('claimed_at'))
      return {
        rows: [
          {
            now_at: new Date().toISOString(),
            ahead: 0,
            retry_at: new Date(Date.now() + 15_000).toISOString(),
          },
        ],
        rowCount: 1,
      };
    if (sql.includes('ticket_at') && sql.includes('claimed_at'))
      return {
        rows: [
          {
            now_at: new Date().toISOString(),
            ahead: 0,
            retry_at: new Date(Date.now() + 15_000).toISOString(),
          },
        ],
        rowCount: 1,
      };
    if (sql.includes('auth_profile_login_breaker_open('))
      return { rows: [{ open: false }], rowCount: 1 };
    if (sql.startsWith("SELECT c.id,v.document->>'status' status")) {
      const cases = db
        .prepare('SELECT id FROM run_cases WHERE project_id=? AND run_id=?')
        .all(params[0], params[1]);
      return rows(
        cases.map(({ id }) => {
          const attempts = state.attempts
            .filter(
              (attempt) =>
                attempt.caseId === id &&
                state.jobs.get(attempt.jobId)?.role !== 'reproducer',
            )
            .sort((a, b) => b.number - a.number);
          const latest = attempts[0];
          return {
            id,
            status: latest?.valid ? (latest.verdict?.status ?? null) : null,
            started: attempts.length > 0,
          };
        }),
      );
    }
    if (sql.startsWith('SELECT c.id AS case_id,v.verdict_id')) {
      return rows(
        params[2].map((caseId) => {
          const latest = state.attempts
            .filter(
              (attempt) =>
                attempt.caseId === caseId &&
                state.jobs.get(attempt.jobId)?.role !== 'reproducer',
            )
            .sort((a, b) => b.number - a.number)[0];
          const job = latest ? state.jobs.get(latest.jobId) : null;
          return {
            case_id: caseId,
            verdict_id: latest?.valid ? (latest.verdict?.id ?? null) : null,
            reason_code: latest?.valid
              ? (latest.verdict?.reasonCode ?? null)
              : null,
            source_role: job?.role ?? null,
            source_stage: job?.document.summary ?? null,
          };
        }),
      );
    }
    if (
      writeHoldQuery(sql) ||
      sql.startsWith('SELECT CASE WHEN is_admin()') ||
      sql === 'SELECT is_admin() AS allowed'
    )
      return original(sql, params);
    if (sql.startsWith("SELECT jsonb_build_object('id',id,'projectId'")) {
      const persisted = db
        .prepare('SELECT * FROM runs WHERE project_id=? AND id=?')
        .get(...params);
      return rows(
        persisted
          ? [
              {
                dto: {
                  ...run,
                  status: persisted.status,
                  phase: persisted.phase,
                  terminationReason: persisted.termination_reason,
                  completion: persisted.completion,
                  version: persisted.version,
                  contextVersion: persisted.context_version,
                  effectiveConfig: JSON.parse(persisted.effective_config),
                  updatedAt: persisted.updated_at,
                  budgetUsed: budget().used,
                },
              },
            ]
          : [],
      );
    }
    const sqlite = sql
      .replace(
        /\s+FOR (?:(?:NO KEY )?UPDATE|SHARE)(?: OF [a-z,]+)?(?: SKIP LOCKED)?/g,
        '',
      )
      .replace(
        'id <> ALL($3::uuid[])',
        'id NOT IN (SELECT value FROM json_each($3))',
      )
      .replace(
        /=\s*ANY\((\$\d+)::uuid\[\]\)/g,
        ' IN (SELECT value FROM json_each($1))',
      )
      .replace(/::(?:jsonb|text|int|integer|boolean|timestamptz|uuid)\b/g, '')
      .replace(
        /clock_timestamp\(\)\+(\$\d+)\*interval '1 second'/g,
        'add_seconds(clock_timestamp(),$1)',
      )
      .replace(
        /\((\w+\.payload->>'updatedAt')\) \+ interval '45 seconds'/g,
        'add_seconds($1,45)',
      )
      .replace(/\bUPDATE (\w+) ([a-z])\s+SET/g, 'UPDATE $1 AS $2 SET')
      .replace(/\bRETURNING [a-z]\.document/g, 'RETURNING document')
      .replace(
        /COALESCE\(result,'\{\}'\)\|\|(\$\d+)/g,
        "json_patch(COALESCE(result,'{}'),$1)",
      )
      .replace(
        /(result|\w\.document|redacted_diagnostic)\|\|(\$\d+|'[^']*')/g,
        'json_patch($1,$2)',
      )
      .replaceAll('jsonb_set(', 'json_set(')
      .replaceAll('to_jsonb(', '(')
      .replace(/'\{(\w+)\}'/g, "'$.$1'")
      .replace(
        'extract(epoch FROM clock_timestamp())',
        "unixepoch(clock_timestamp(),'subsec')",
      );
    const statement = db.prepare(sqlite);
    const bindings = Object.fromEntries(
      [...new Set(sqlite.match(/\$\d+/g) ?? [])].map((key) => {
        const value = params[Number(key.slice(1)) - 1];
        return [
          key,
          value instanceof Date
            ? value.toISOString()
            : typeof value === 'boolean'
              ? Number(value)
              : value !== null && typeof value === 'object'
                ? JSON.stringify(value)
                : value,
        ];
      }),
    );
    return statement.columns().length
      ? rows(statement.all(bindings).map(decode))
      : { rows: [], rowCount: Number(statement.run(bindings).changes) };
  };
  const restart = () =>
    new Coordinator({
      db: {
        actor: async (_actor, work) => {
          db.exec('BEGIN');
          try {
            const result = await work(client);
            db.exec('COMMIT');
            return result;
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
        },
      },
      vault: {},
      serviceActor: { userId: run.creatorId },
    });
  const job = (id) =>
    decode(db.prepare('SELECT * FROM jobs WHERE id=?').get(id));
  const reproductions = (finding) =>
    db
      .prepare(
        "SELECT * FROM jobs WHERE project_id=? AND run_id=? AND role='reproducer' AND result->>'findingId'=? ORDER BY attempt",
      )
      .all(run.projectId, run.id, finding.id)
      .map(decode);
  const attempts = (finding) =>
    reproductions(finding).map((source) => source.attempt);
  const snapshot = (finding) => {
    const persisted = decode(
      db
        .prepare('SELECT status,document FROM findings WHERE id=?')
        .get(finding.id),
    );
    assert.equal(persisted.document.status, persisted.status);
    const { used, reserved } = budget();
    return {
      finding: persisted.status,
      attempts: attempts(finding),
      finalizers: db
        .prepare(
          "SELECT count(*) AS n FROM jobs WHERE project_id=? AND run_id=? AND role='finalizer'",
        )
        .get(run.projectId, run.id).n,
      budget: [used.reproductions, reserved.reproductions ?? 0],
    };
  };
  const scope = { projectId: run.projectId, workerId: 'fixture-worker' };
  const claim = () => restart().claim(scope);
  const claimJob = async (id) => {
    const lease = await claim();
    assert.equal(lease?.task.id, id);
    return {
      taskId: id,
      fencingToken: lease.fencingToken,
      leaseToken: lease.leaseToken,
      contextVersion: lease.contextVersion,
    };
  };
  const addWorker = ({ id, ...options }, caseId = null) => {
    const queued = f.addJob(caseId, { ...options, status: 'queued' });
    const taskId = id ?? queued.id;
    seedJob({
      ...queued,
      id: taskId,
      document: { ...queued.document, id: taskId },
    });
    return claimJob(taskId);
  };
  const allocateExclusiveAuth = async (proof) => {
    const profileId = randomUUID();
    const profile = {
      id: profileId,
      projectId: run.projectId,
      environmentId: null,
      name: 'Fixture exclusive account',
      mode: 'form',
      allowedOrigins: run.effectiveConfig.allowedOrigins,
      sharingPolicy: 'exclusive_run',
      hasSecret: true,
      version: 1,
      status: 'active',
      formConfig: { detectionMode: 'ai', loginUrl: run.targetUrl },
    };
    db.prepare('INSERT INTO auth_profiles VALUES(?,?,1,NULL,0)').run(
      profileId,
      run.projectId,
    );
    db.prepare('INSERT INTO auth_profile_versions VALUES(?,?,1,?)').run(
      profileId,
      run.projectId,
      JSON.stringify(profile),
    );
    db.prepare(
      "UPDATE runs SET auth_profile_id=?,auth_profile_version=1,effective_config=json_set(effective_config,'$.authProfileVersion',1) WHERE id=?",
    ).run(profileId, run.id);
    db.prepare(
      "UPDATE jobs SET result=json_set(result,'$.authContextId',?) WHERE id=?",
    ).run(randomUUID(), proof.taskId);
    const binding = await restart().allocateAuthSession(scope, proof);
    const state = () =>
      db
        .prepare(
          `SELECT l.status,l.phase,l.released_at,l.release_reason,s.status AS session_status,s.task_id
       FROM auth_profile_run_locks l JOIN auth_execution_sessions s ON s.id=l.auth_session_id
       WHERE l.project_id=? AND l.auth_session_id=?`,
        )
        .get(run.projectId, binding.sessionId);
    assert.deepEqual(
      { ...state() },
      {
        status: 'held',
        phase: 'initializing',
        released_at: null,
        release_reason: null,
        session_status: 'allocated',
        task_id: proof.taskId,
      },
    );
    return state;
  };
  const holdFinding = (finding) => {
    // This is another run's exact retest, not a write by the reproducer.
    const peer = {
      id: randomUUID(),
      projectId: run.projectId,
      runId: randomUUID(),
      retestOf: finding.id,
    };
    f.addCaseRow(peer);
    const pending = f.insertIntent({
      caseId: peer.id,
      runId: peer.runId,
      outcome: 'pending',
    });
    return {
      intentOutcome: () =>
        db.prepare('SELECT outcome FROM action_intents WHERE id=?').get(pending)
          .outcome,
      settle: (outcome) =>
        assert.equal(
          db
            .prepare(
              "UPDATE action_intents SET outcome=?,execution_state='completed' WHERE id=? AND outcome='pending'",
            )
            .run(outcome, pending).changes,
          1,
        ),
    };
  };
  const arm = async ({ hold = true } = {}) => {
    const coordinator = restart();
    const finding = addFinding();
    await coordinator.tick(run.projectId);
    const [first] = reproductions(finding);
    assert.deepEqual(snapshot(finding), {
      finding: 'suspected',
      attempts: [1],
      finalizers: 0,
      budget: [0, 1],
    });
    assert.equal(first.status, 'queued');
    const proof = await claimJob(first.id);
    // Case-attempt allocation normally follows claim when the Worker opens
    // its context. No browser or context bootstrap is needed for these jobs.
    db.prepare(
      'INSERT INTO case_attempts(id,project_id,run_id,case_id,task_id,status,started_at) VALUES(?,?,?,?,?,?,?)',
    ).run(
      randomUUID(),
      run.projectId,
      run.id,
      first.case_id,
      first.id,
      'running',
      timestamp(),
    );
    const peer = hold ? holdFinding(finding) : null;
    return {
      finding,
      first,
      originalTaskId: state.findings.get(finding.id).original_task_id,
      proof,
      ...peer,
      stop: async (outcome = 'timeout') => {
        const code = outcome === 'refused' ? 'MODEL_FAILURE' : 'MODEL_TIMEOUT';
        await coordinator.stopTask(scope, proof, 'model_failure', {
          code,
          outcome,
        });
        const source = job(first.id);
        assert.equal(source.status, 'interrupted');
        assert.equal(source.finished_at.toISOString(), timestamp());
        assert.equal(source.lease_until, null);
        assert.equal(source.result.failure.code, code);
        assert.ok(source.result.failure.detail.startsWith(`${outcome}:`));
        if (peer) assert.equal(peer.intentOutcome(), 'pending');
        return source;
      },
    };
  };
  const clarification = () => {
    const input = {
      id: randomUUID(),
      runId: run.id,
      kind: 'clarification',
      status: 'pending',
      prompt: '核对独立用例的测试范围',
      expiresAt: new Date(now + 90_000).toISOString(),
      version: 1,
    };
    const waiter = f.addJob(null, {
      role: 'coordinator',
      stage: 'plan',
      status: 'waiting',
      result: { inputId: input.id },
    });
    seedJob(waiter);
    db.prepare('INSERT INTO input_requests VALUES(?,?,?,?,?)').run(
      input.id,
      run.projectId,
      run.id,
      JSON.stringify(input),
      input.version,
    );
    return () => {
      // Model the unrelated input resolution, not another retry decision.
      db.prepare(
        'UPDATE input_requests SET document=?,version=2 WHERE id=?',
      ).run(
        JSON.stringify({ ...input, status: 'resolved', version: 2 }),
        input.id,
      );
      db.prepare(
        "UPDATE jobs SET status='queued' WHERE id=? AND status='waiting'",
      ).run(waiter.id);
      assert.equal(
        db
          .prepare(
            "UPDATE runs SET status='running' WHERE id=? AND status='awaiting_input'",
          )
          .run(run.id).changes,
        1,
      );
    };
  };
  return {
    addFinding,
    addWorker,
    insertIntent: f.insertIntent,
    allocateExclusiveAuth,
    arm,
    attempts,
    claim,
    claimJob,
    holdFinding,
    job,
    snapshot,
    clarification,
    sqlTrace,
    addActedExecutor: async () => {
      const { definition } = f.addCase('not_run');
      f.addCaseRow(definition);
      const proof = await addWorker(
        {
          role: 'executor',
          stage: 'execute',
          id: 'ffffffff-ffff-4fff-bfff-ffffffffffff',
        },
        definition.id,
      );
      // An expired executor with an unsettled action is recovered, not
      // requeued. (A purely read-only one is re-executed once, P21 #8.)
      f.insertIntent({
        taskId: proof.taskId,
        caseId: definition.id,
        kind: null,
        outcome: 'unknown',
      });
      return proof;
    },
    legacyCleanupSnapshot: (taskId) => {
      // Recreate the durable state written before scheduling receipts existed;
      // all other cleanup rows come from the real stopTask transaction.
      db.prepare(
        `DELETE FROM audit_log WHERE project_id=? AND object_id=?
        AND action='reproduction.scheduling' AND redacted_summary->>'taskId'=?`,
      ).run(run.projectId, run.id, taskId);
    },
    recoveriesOf: (id) =>
      db
        .prepare(
          `SELECT status FROM jobs WHERE project_id=? AND run_id=?
      AND document->>'summary'='recover' AND result->>'previousTaskId'=?`,
        )
        .all(run.projectId, run.id, id)
        .map(({ status }) => status),
    skipLockedFinding: (id) => {
      skippedFindingLocks.add(id);
      return () => skippedFindingLocks.delete(id);
    },
    now: () => now,
    reap: () => restart().leases.recoverExpired(scope),
    stopWorker: (proof) => restart().stopTask(scope, proof, 'worker_failure'),
    finishExplorer: (proof) =>
      restart().finish(scope, proof, { stage: 'explore' }),
    waitForInput: (proof) =>
      restart().waitForInput(
        scope,
        proof,
        'clarification',
        '核对独立用例的测试范围',
        90_000,
      ),
    inputStatus: (id) =>
      decode(
        db.prepare('SELECT document FROM input_requests WHERE id=?').get(id),
      ).document.status,
    completeInterrupted: (proof, result) =>
      restart().leases.complete(scope, proof, {
        fencingToken: proof.fencingToken,
        status: 'interrupted',
        result,
        resultHash: hashPayload(result),
      }),
    seedLegacySuccessor: (finding, caseId) => {
      const coordinator = restart();
      return coordinator.tx(async (client) => {
        // Seed dispatch by an older scheduler, without cleaning attempt 1.
        const id = await coordinator.enqueue(
          client,
          run,
          'reproducer',
          'reproduce',
          finding.id,
          caseId,
          2,
          { findingId: finding.id, entryUrl: run.targetUrl },
        );
        db.prepare(
          "UPDATE run_budgets SET reserved=json_set(reserved,'$.reproductions',COALESCE(reserved->>'reproductions',0)+1) WHERE run_id=?",
        ).run(run.id);
        db.prepare(
          `INSERT INTO budget_reservations(id,project_id,run_id,task_id,request_id,kind,reserved,status)
           VALUES(?,?,?,?,?,'reproduction','{"reproductions":1}','reserved')`,
        ).run(randomUUID(), run.projectId, run.id, id, randomUUID());
        return job(id);
      });
    },
    caseAttempt: (id) =>
      decode(
        db
          .prepare(
            'SELECT status,finished_at FROM case_attempts WHERE task_id=?',
          )
          .get(id),
      ),
    invalidPlanWithReviewedChildren: () => {
      const children = db
        .prepare(
          "SELECT id,status FROM jobs WHERE project_id=? AND run_id=? AND role IN ('executor','explorer','reproducer')",
        )
        .all(run.projectId, run.id);
      assert.ok(children.length >= 2);
      for (const child of children)
        assert.ok(
          ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(
            child.status,
          ),
        );
      writeSession({
        ...state.session,
        status: 'reviewing',
        planningStopped: false,
        invalidPlanStreak: 1,
        reviewedTaskIds: children.map((child) => child.id),
      });
    },
    queuedPlanRounds: () =>
      db
        .prepare(
          "SELECT result->>'sessionRound' AS round FROM jobs WHERE project_id=? AND run_id=? AND role='coordinator' AND status='queued' ORDER BY round",
        )
        .all(run.projectId, run.id)
        .map(({ round }) => round),
    schedulingReceipts: (id) =>
      db
        .prepare(
          `SELECT redacted_summary,created_at FROM audit_log WHERE project_id=? AND object_id=?
         AND action='reproduction.scheduling' AND redacted_summary->>'taskId'=? ORDER BY audit_log.id`,
        )
        .all(run.projectId, run.id, id)
        .map(decode),
    runStatus: () =>
      db.prepare('SELECT status FROM runs WHERE id=?').get(run.id).status,
    terminationReason: () =>
      db.prepare('SELECT termination_reason FROM runs WHERE id=?').get(run.id)
        .termination_reason,
    releasedAt: (id) =>
      db.prepare('SELECT released_at FROM task_leases WHERE task_id=?').get(id)
        .released_at,
    interruptions: (id) =>
      db
        .prepare(
          `SELECT count(*) AS n FROM run_events WHERE project_id=? AND run_id=? AND type='task.updated'
       AND payload->>'id'=? AND payload->>'status'='interrupted'`,
        )
        .get(run.projectId, run.id, id).n,
    tick: () => restart().tick(run.projectId),
    elapse: (ms) => {
      now += ms;
    },
  };
}

for (const legacy of [false, true]) {
  test(`P76: a successful save prevents whole-case replay at ${legacy ? 'receipt recovery' : 'interruption'}`, async (t) => {
    const f = reproductionRetryFixture(t, { allowWrites: true });
    const { finding, first, stop } = await f.arm({ hold: false });
    // Restore the state of an older scheduler by seeding the ledger after
    // the retry receipt has been created, before the first dispatch tick.
    if (legacy) await stop();
    f.insertIntent({
      taskId: first.id,
      caseId: first.case_id,
      kind: 'save',
      outcome: 'succeeded',
    });
    if (!legacy) await stop();
    assert.equal(
      f
        .schedulingReceipts(first.id)
        .some(({ redacted_summary }) => !!redacted_summary.retry),
      legacy,
    );
    await f.tick();
    await f.tick();
    assert.deepEqual(f.snapshot(finding), {
      finding: 'blocked',
      attempts: [1],
      finalizers: 1,
      budget: [1, 0],
    });
    if (legacy)
      assert.equal(
        f.schedulingReceipts(first.id).at(-1).redacted_summary.closed,
        true,
      );
  });
}

test('P76: a read-only reproducer can retry after another task saved the same case', async (t) => {
  const f = reproductionRetryFixture(t, { allowWrites: true });
  const { finding, first, originalTaskId, stop } = await f.arm({ hold: false });
  f.insertIntent({
    caseId: first.case_id,
    taskId: originalTaskId,
    kind: 'save',
    outcome: 'succeeded',
  });
  f.insertIntent({
    caseId: first.case_id,
    taskId: first.id,
    kind: null,
    outcome: 'succeeded',
  });
  await stop();
  await f.tick();
  assert.deepEqual(f.attempts(finding), [1, 2]);
});

test('#10 v3 #1: cleanup of a historical blocked reproduction leaves an independent auth holder untouched', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, first, stop } = await f.arm({ hold: false });
  const interrupted = await stop('refused');
  f.legacyCleanupSnapshot(first.id);
  const attempt = f.caseAttempt(first.id);
  const releasedAt = f.releasedAt(first.id);
  assert.equal(attempt.status, 'interrupted');
  assert.equal(f.interruptions(first.id), 1);
  const blocked = {
    finding: 'blocked',
    attempts: [1],
    finalizers: 0,
    budget: [1, 0],
  };
  assert.deepEqual(f.snapshot(finding), blocked);
  const sibling = await f.addWorker({ role: 'explorer', stage: 'explore' });
  const auth = await f.allocateExclusiveAuth(sibling);
  const held = auth();
  const before = f.sqlTrace.length;
  f.elapse(100);
  await f.tick();
  await f.tick();
  assert.deepEqual(
    auth(),
    held,
    'no release of the unrelated live task’s exclusive credential',
  );
  assert.equal(f.job(sibling.taskId).status, 'running');
  assert.deepEqual(f.snapshot(finding), blocked);
  assert.deepEqual(f.job(first.id), interrupted);
  assert.deepEqual(f.caseAttempt(first.id), attempt);
  assert.equal(f.releasedAt(first.id), releasedAt);
  assert.equal(f.interruptions(first.id), 1);
  assert.deepEqual(f.schedulingReceipts(first.id), []);
  assert.equal(
    f.sqlTrace
      .slice(before)
      .some(
        ({ sql, params }) =>
          params.includes(first.id) &&
          sql.startsWith('UPDATE auth_execution_sessions'),
      ),
    false,
    'the three legacy facts suppress actual re-cleanup, not just its notification',
  );
});

test('#10 v3 #1: cleaning an interrupted predecessor does not release attempt two’s credential', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, first, stop } = await f.arm({ hold: false });
  await stop();
  // On the old scheduler the successor was dispatched in stopTask; otherwise
  // model that old queued row in the same fixture without a new v2 receipt.
  if (f.attempts(finding).length === 1)
    await f.seedLegacySuccessor(finding, first.case_id);
  f.legacyCleanupSnapshot(first.id);
  const second = await f.claim();
  assert.equal(second.task.role, 'reproducer');
  assert.equal(second.task.attempt, 2);
  const auth = await f.allocateExclusiveAuth({
    ...second,
    taskId: second.task.id,
  });
  const held = auth();
  f.elapse(100);
  await f.tick();
  assert.deepEqual(auth(), held);
  assert.equal(f.job(second.task.id).status, 'running');
  assert.equal(f.interruptions(first.id), 1);
  assert.deepEqual(f.snapshot(finding), {
    finding: 'suspected',
    attempts: [1, 2],
    finalizers: 0,
    budget: [1, 1],
  });
});

test('#10 v3 control: an actual reproducer stop still ends its own exclusive sign-in', async (t) => {
  const f = reproductionRetryFixture(t);
  const { proof, stop } = await f.arm({ hold: false });
  const auth = await f.allocateExclusiveAuth(proof);
  f.elapse(100);
  await stop('refused');
  assert.deepEqual(
    { ...auth() },
    {
      status: 'released',
      phase: 'initializing',
      released_at: new Date(f.now()).toISOString(),
      release_reason: 'interrupted',
      session_status: 'ended',
      task_id: proof.taskId,
    },
  );
});

test('#10 v3 #2: a sibling worker_failure does not invalidate a ready reproduction retry', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, first, stop } = await f.arm({ hold: false });
  const explorer = await f.addWorker({ role: 'explorer', stage: 'explore' });
  const terminal = await stop();
  if (f.attempts(finding).length === 1) {
    assert.deepEqual(
      f
        .schedulingReceipts(first.id)
        .map(({ redacted_summary }) => redacted_summary),
      [
        {
          taskId: first.id,
          fence: String(terminal.fencing_token),
          cleaned: true,
          retry: {},
        },
      ],
    );
  }
  await f.stopWorker(explorer);
  assert.equal(f.terminationReason(), 'worker_failure');
  assert.equal(f.runStatus(), 'running');
  await f.tick();
  const snapshot = f.snapshot(finding);
  const lease = await f.claim();
  assert.deepEqual(
    { snapshot, claimed: [lease?.task.role, lease?.task.attempt] },
    {
      snapshot: {
        finding: 'suspected',
        attempts: [1, 2],
        finalizers: 0,
        budget: [1, 1],
      },
      claimed: ['reproducer', 2],
    },
  );
  await f.tick();
  assert.deepEqual(f.snapshot(finding), snapshot);
  assert.deepEqual(f.job(first.id), terminal);
  assert.equal(f.terminationReason(), 'worker_failure');
});

test('#10 v3 #2: reaper admission survives a worker_failure added by recovery in the same tick', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, first } = await f.arm({ hold: false });
  const sibling = await f.addActedExecutor();
  // In the baseline tick the first reproduction's admission precedes the
  // worker_failure transition. Pin the same row order in every A/B arm.
  assert.ok(first.id < sibling.taskId);
  f.elapse(45_000);
  await f.tick();
  assert.equal(f.terminationReason(), 'worker_failure');
  assert.deepEqual(f.recoveriesOf(sibling.taskId), ['queued']);
  assert.equal(f.job(sibling.taskId).status, 'interrupted');
  assert.equal(f.job(first.id).status, 'interrupted');
  assert.deepEqual(f.snapshot(finding), {
    finding: 'suspected',
    attempts: [1, 2],
    finalizers: 0,
    budget: [1, 1],
  });
});

test('#10 v3 control: worker_failure still prevents first admission without a receipt', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, first, stop } = await f.arm({ hold: false });
  const explorer = await f.addWorker({ role: 'explorer', stage: 'explore' });
  await f.stopWorker(explorer);
  assert.equal(f.terminationReason(), 'worker_failure');
  await stop();
  assert.equal(
    f
      .schedulingReceipts(first.id)
      .some(({ redacted_summary }) => !!redacted_summary.retry),
    false,
  );
  assert.deepEqual(f.snapshot(finding), {
    finding: 'blocked',
    attempts: [1],
    finalizers: 0,
    budget: [1, 0],
  });
});

test('#10: a late exact peer defers a transient retry, not an independent reproduction', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, first, settle, stop } = await f.arm();
  const independent = f.addFinding();
  const terminal = await stop();
  const releasedAt = f.releasedAt(first.id);
  assert.equal(f.interruptions(first.id), 1);
  const stopped = f.snapshot(finding);
  f.elapse(WRITE_HOLD_WAIT_MS - 1);
  await f.tick();
  const receipts = f.schedulingReceipts(first.id);
  const waiting = f.snapshot(finding);
  const beforeSettlement = f.attempts(independent);
  settle('succeeded');
  await f.tick();
  const resumed = f.snapshot(finding);
  await f.tick();
  f.elapse(WRITE_HOLD_WAIT_MS);
  await f.tick();
  assert.deepEqual(f.job(first.id), terminal);
  assert.equal(f.releasedAt(first.id), releasedAt);
  assert.deepEqual(
    f
      .schedulingReceipts(first.id)
      .filter(({ redacted_summary }) => !redacted_summary.closed),
    receipts,
  );
  assert.equal(f.interruptions(first.id), 1);
  assert.deepEqual(
    {
      stopped,
      waiting,
      beforeSettlement,
      resumed,
      repeated: f.snapshot(finding),
      independent: f.attempts(independent),
    },
    {
      stopped: {
        finding: 'suspected',
        attempts: [1],
        finalizers: 0,
        budget: [1, 0],
      },
      waiting: {
        finding: 'suspected',
        attempts: [1],
        finalizers: 0,
        budget: [1, 1],
      },
      beforeSettlement: [1],
      resumed: {
        finding: 'suspected',
        attempts: [1, 2],
        finalizers: 0,
        budget: [1, 2],
      },
      repeated: {
        finding: 'suspected',
        attempts: [1, 2],
        finalizers: 0,
        budget: [1, 2],
      },
      independent: [1],
    },
  );
});

for (const terminalHold of ['unknown', 'expired', 'cleared after expiry']) {
  test(`#10: a deferred retry abandoned on ${terminalHold} never re-arms`, async (t) => {
    const f = reproductionRetryFixture(t);
    const { finding, first, settle, stop } = await f.arm();
    const terminal = await stop();
    f.elapse(WRITE_HOLD_WAIT_MS - 1);
    await f.tick();
    assert.deepEqual(
      f.snapshot(finding),
      {
        finding: 'suspected',
        attempts: [1],
        finalizers: 0,
        budget: [1, 0],
      },
      'even with no active sibling, do not enqueue a finalizer during the wait',
    );
    if (terminalHold === 'unknown') settle('unknown');
    else f.elapse(terminalHold === 'expired' ? 1 : 2);
    if (terminalHold === 'cleared after expiry') settle('succeeded');
    await f.tick();
    const abandoned = {
      finding: 'blocked',
      attempts: [1],
      finalizers: 1,
      budget: [1, 0],
    };
    assert.deepEqual(f.snapshot(finding), abandoned);
    if (terminalHold === 'expired') settle('succeeded');
    f.elapse(WRITE_HOLD_WAIT_MS);
    await f.tick();
    assert.deepEqual(f.snapshot(finding), abandoned);
    assert.deepEqual(f.job(first.id), terminal);
  });
}

test('#10: fallback finalization also waits for the deferred retry with no session', async (t) => {
  const f = reproductionRetryFixture(t, { session: false });
  const { finding, settle, stop } = await f.arm();
  await stop();
  f.elapse(4000);
  await f.tick();
  assert.deepEqual(f.snapshot(finding), {
    finding: 'suspected',
    attempts: [1],
    finalizers: 0,
    budget: [1, 0],
  });
  settle('succeeded');
  await f.tick();
  await f.tick();
  assert.deepEqual(f.snapshot(finding), {
    finding: 'suspected',
    attempts: [1, 2],
    finalizers: 0,
    budget: [1, 1],
  });
});

test('#10: recovering an expired reproducer keeps the retry through an unrelated input pause', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, first, settle } = await f.arm();
  const resolve = f.clarification();
  f.elapse(45_000);
  await f.tick();
  const terminal = f.job(first.id);
  const releasedAt = f.releasedAt(first.id);
  assert.equal(terminal.status, 'interrupted');
  assert.equal(terminal.result.failure.code, 'LEASE_EXPIRED');
  assert.equal(f.runStatus(), 'awaiting_input');
  f.elapse(1000);
  await f.tick();
  assert.deepEqual(f.snapshot(finding), {
    finding: 'suspected',
    attempts: [1],
    finalizers: 0,
    budget: [1, 0],
  });
  settle('succeeded');
  // Clear ledger alone cannot enqueue while this unrelated input is pending.
  await f.tick();
  assert.deepEqual(f.attempts(finding), [1]);
  resolve();
  await f.tick();
  await f.tick();
  assert.deepEqual(f.snapshot(finding), {
    finding: 'suspected',
    attempts: [1, 2],
    finalizers: 0,
    budget: [1, 1],
  });
  assert.deepEqual(f.job(first.id), terminal);
  assert.equal(f.releasedAt(first.id), releasedAt);
  assert.equal(f.interruptions(first.id), 1);
});

test('partial model output blocks reproduction retries even without an outstanding write', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, first, stop } = await f.arm({ hold: false });
  const terminal = await stop('partial_output');
  assert.equal(terminal.result.failure.code, 'MODEL_TIMEOUT');
  assert.equal(f.snapshot(finding).finding, 'blocked');
  await f.tick();
  assert.deepEqual(f.snapshot(finding).attempts, [1]);
  assert.deepEqual(f.job(first.id), terminal);
});

test('#10: a refused model failure is ineligible even when the exact peer is pending', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, first, settle, stop } = await f.arm();
  const terminal = await stop('refused');
  assert.deepEqual(f.snapshot(finding), {
    finding: 'blocked',
    attempts: [1],
    finalizers: 0,
    budget: [1, 0],
  });
  settle('succeeded');
  await f.tick();
  assert.deepEqual(f.snapshot(finding), {
    finding: 'blocked',
    attempts: [1],
    finalizers: 1,
    budget: [1, 0],
  });
  assert.deepEqual(f.job(first.id), terminal);
});

// The review probes keep the earlier A/B assertions independently from the
// new guarantees about when a deferred retry can be admitted.
for (const afterFinishMs of [14_999, 15_001]) {
  test(`pi-b review: clear ledger at first reaper cleanup after ${afterFinishMs} ms`, async (t) => {
    const f = reproductionRetryFixture(t);
    const { finding, first } = await f.arm({ hold: false });
    f.elapse(45_000);
    assert.deepEqual(await f.reap(), { requeued: 0, interrupted: 1 });
    const terminal = f.job(first.id);
    assert.equal(terminal.status, 'interrupted');
    assert.equal(terminal.result.failure.code, 'LEASE_EXPIRED');
    assert.equal(terminal.finished_at.getTime(), f.now());
    assert.equal(f.interruptions(first.id), 0);
    f.elapse(afterFinishMs);
    await f.tick();
    assert.deepEqual(
      f.snapshot(finding),
      {
        finding: 'suspected',
        attempts: [1, 2],
        finalizers: 0,
        budget: [1, 1],
      },
      'first cleanup of an unheld transient source should keep its normal immediate retry',
    );
    await f.tick();
    assert.equal(f.interruptions(first.id), 1);
    assert.deepEqual(f.job(first.id), terminal);
  });
}

test('pi-b review: sibling finish between reaper and per-run cleanup keeps exactly one interruption event', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, first } = await f.arm({ hold: false });
  f.elapse(45_000);
  assert.deepEqual(await f.reap(), { requeued: 0, interrupted: 1 });
  assert.equal(f.interruptions(first.id), 0);
  const explorer = await f.addWorker({ role: 'explorer', stage: 'explore' });
  const liveSibling = await f.addWorker({ role: 'explorer', stage: 'explore' });
  await f.finishExplorer(explorer);
  const afterFinish = f.attempts(finding);
  assert.equal(f.job(liveSibling.taskId).status, 'running');
  await f.tick();
  await f.tick();
  assert.deepEqual(
    {
      afterFinish,
      afterTick: f.attempts(finding),
      interrupts: f.interruptions(first.id),
    },
    { afterFinish: [1], afterTick: [1, 2], interrupts: 1 },
  );
});

test('#10 extra: a skipped Finding lock defers first cleanup, not just its notification', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, first } = await f.arm({ hold: false });
  f.elapse(45_000);
  assert.deepEqual(await f.reap(), { requeued: 0, interrupted: 1 });
  const terminal = f.job(first.id);
  const release = f.skipLockedFinding(finding.id);
  await f.tick();
  assert.deepEqual(f.snapshot(finding), {
    finding: 'suspected',
    attempts: [1],
    finalizers: 0,
    budget: [1, 0],
  });
  assert.deepEqual(f.schedulingReceipts(first.id), []);
  assert.equal(f.interruptions(first.id), 0);
  release();
  await f.tick();
  await f.tick();
  assert.deepEqual(f.snapshot(finding), {
    finding: 'suspected',
    attempts: [1, 2],
    finalizers: 0,
    budget: [1, 1],
  });
  assert.equal(
    f
      .schedulingReceipts(first.id)
      .filter(({ redacted_summary }) => redacted_summary.cleaned).length,
    1,
  );
  assert.equal(f.interruptions(first.id), 1);
  assert.deepEqual(f.job(first.id), terminal);
});

test('#10 extra: a legacy successor does not stand in for source cleanup', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, first } = await f.arm({ hold: false });
  f.elapse(45_000);
  assert.deepEqual(await f.reap(), { requeued: 0, interrupted: 1 });
  const terminal = f.job(first.id);
  const releasedAt = f.releasedAt(first.id);
  const successor = await f.seedLegacySuccessor(finding, first.case_id);
  const expected = {
    finding: 'suspected',
    attempts: [1, 2],
    finalizers: 0,
    budget: [1, 1],
  };
  assert.equal(successor.status, 'queued');
  assert.deepEqual(f.snapshot(finding), expected);
  assert.equal(f.interruptions(first.id), 0);
  assert.deepEqual(f.schedulingReceipts(first.id), []);

  f.elapse(1000);
  await f.tick();
  const receipts = f.schedulingReceipts(first.id);
  assert.deepEqual(
    receipts.map(({ redacted_summary }) => redacted_summary),
    [
      {
        taskId: first.id,
        fence: String(terminal.fencing_token),
        cleaned: true,
      },
    ],
  );
  assert.equal(f.interruptions(first.id), 1);
  for (let i = 0; i < 2; i++) {
    f.elapse(1000);
    await f.tick();
    assert.deepEqual(f.schedulingReceipts(first.id), receipts);
    assert.equal(f.interruptions(first.id), 1);
    assert.deepEqual(f.snapshot(finding), expected);
    assert.deepEqual(f.job(successor.id), successor);
    assert.deepEqual(f.job(first.id), terminal);
    assert.equal(f.releasedAt(first.id), releasedAt);
  }
});

test('pi-b review: a generic completion event does not stand in for reproduction cleanup', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, first, proof, intentOutcome } = await f.arm();
  // The compatibility API may return interrupted with no Coordinator failure
  // diagnosis. Its event is real but that path does not settle reproduction.
  const completed = await f.completeInterrupted(proof, first.result);
  assert.equal(completed.status, 'interrupted');
  assert.equal(f.interruptions(first.id), 1);
  assert.equal(f.caseAttempt(first.id).status, 'running');
  assert.deepEqual(f.snapshot(finding).budget, [0, 1]);
  const terminal = f.job(first.id);
  await f.tick();
  const afterCleanup = f.caseAttempt(first.id);
  const releasedAt = f.releasedAt(first.id);
  const receipts = f.schedulingReceipts(first.id);
  const events = f.interruptions(first.id);
  f.elapse(1000);
  await f.tick();
  assert.equal(intentOutcome(), 'pending');
  assert.deepEqual(
    { status: f.caseAttempt(first.id).status, ...f.snapshot(finding) },
    {
      status: 'interrupted',
      finding: 'blocked',
      attempts: [1],
      finalizers: 1,
      budget: [1, 0],
    },
  );
  assert.deepEqual(f.caseAttempt(first.id), afterCleanup);
  assert.equal(f.releasedAt(first.id), releasedAt);
  assert.deepEqual(f.schedulingReceipts(first.id), receipts);
  assert.equal(f.interruptions(first.id), events);
  assert.deepEqual(f.job(first.id), terminal);
});

test('pi-b review: last independent finish cannot bypass pending clarification', async (t) => {
  const f = reproductionRetryFixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: f.now() });
  const { finding, settle, stop } = await f.arm();
  const explorer = await f.addWorker({ role: 'explorer', stage: 'explore' });
  const manager = await f.addWorker({
    role: 'coordinator',
    stage: 'plan',
    result: { sessionRound: 2 },
  });
  const input = await f.waitForInput(manager);
  assert.equal(input.status, 'pending');
  assert.equal(f.job(manager.taskId).status, 'waiting');
  assert.equal(f.runStatus(), 'running', 'live siblings keep the run running');
  await stop();
  settle('succeeded');
  await f.finishExplorer(explorer);
  const afterFinish = f.attempts(finding);
  await f.tick();
  const actual = { runStatus: f.runStatus(), attempts: f.attempts(finding) };
  // Real Coordinator.claim (including claimTask and slot bookkeeping), not
  // just a report projection. Do not resolve input or execute any claim.
  const claimed = await f.claim();
  assert.equal(f.inputStatus(input.id), 'pending');
  assert.deepEqual(
    { afterFinish, actual, claimed: claimed?.task ?? null },
    {
      afterFinish: [1],
      actual: { runStatus: 'awaiting_input', attempts: [1] },
      claimed: null,
    },
  );
});

test('pi-b review: unrelated finish does not lock another abandoned Finding', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, settle, stop } = await f.arm();
  const explorer = await f.addWorker({ role: 'explorer', stage: 'explore' });
  await stop();
  settle('unknown');
  const from = f.sqlTrace.length;
  await f.finishExplorer(explorer);
  const finishQueries = f.sqlTrace.slice(from);
  // Inspect the PostgreSQL statements before translation strips row locks.
  const runLock = finishQueries.findIndex(({ sql }) =>
    /\bFROM runs\b[\s\S]*\bFOR UPDATE\b/.test(sql),
  );
  const findLock = finishQueries.findIndex(
    ({ sql, params }) =>
      params.includes(finding.id) &&
      /\bFROM findings\b[\s\S]*\bFOR UPDATE\b/.test(sql),
  );
  assert.notEqual(runLock, -1);
  assert.equal(findLock, -1);
  await f.tick();
  assert.equal(f.snapshot(finding).finding, 'blocked');
});

test('pi-b review: a deferred reproducer cannot delay the independent invalid-plan retry', async (t) => {
  const f = reproductionRetryFixture(t);
  const { stop } = await f.arm();
  await stop();
  // No unreviewed result (or new message) can independently cause a replan.
  f.invalidPlanWithReviewedChildren();
  assert.deepEqual(f.queuedPlanRounds(), []);
  await f.tick();
  const initial = f.queuedPlanRounds();
  f.elapse(15_001);
  await f.tick();
  assert.deepEqual(
    { initial, afterDeadline: f.queuedPlanRounds() },
    { initial: [2], afterDeadline: [2] },
  );
});

async function readyRetryAndIndependentFinding(t) {
  const f = reproductionRetryFixture(t, { session: false });
  const { finding: retry, settle, stop } = await f.arm();
  await stop();
  const independent = f.addFinding();
  settle('succeeded');
  await f.tick();
  return { retry: f.attempts(retry), independent: f.attempts(independent) };
}

test('pi-b review: ready retry without a session does not suppress an independent first attempt in the idle tick', async (t) => {
  const { independent } = await readyRetryAndIndependentFinding(t);
  assert.deepEqual(independent, [1]);
});

test('#10 extra: the same idle tick also dispatches the cleared retry without a session', async (t) => {
  const { retry } = await readyRetryAndIndependentFinding(t);
  assert.deepEqual(retry, [1, 2]);
});

test('pi-b review: zero reproduction capacity with a preceding clear Finding does not wait on a later initial hold', async (t) => {
  const f = reproductionRetryFixture(t, { maxReproductions: 0 });
  // Keep the pre-redo SessionReport wait's wall clock aligned with the DB
  // clock, so the historical regression is first-tick 0, after deadline 1.
  t.mock.timers.enable({ apis: ['Date'], now: f.now() });
  const clear = f.addFinding({ id: '00000000-0000-4000-8000-000000000001' });
  const held = f.addFinding({ id: '00000000-0000-4000-8000-000000000002' });
  const { intentOutcome } = f.holdFinding(held);
  await f.tick();
  const initial = f.snapshot(held);
  f.elapse(15_001);
  t.mock.timers.tick(15_001);
  await f.tick();
  const afterDeadline = f.snapshot(held);
  assert.equal(intentOutcome(), 'pending');
  assert.deepEqual(f.attempts(clear), []);
  const unfunded = {
    finding: 'suspected',
    attempts: [],
    finalizers: 1,
    budget: [0, 0],
  };
  assert.deepEqual(
    { initial, afterDeadline },
    { initial: unfunded, afterDeadline: unfunded },
  );
});

test('#10 extra: the first pending observation starts a fresh window after delayed reaper cleanup', async (t) => {
  const f = reproductionRetryFixture(t);
  const { finding, first, settle, intentOutcome } = await f.arm();
  f.elapse(45_000);
  assert.deepEqual(await f.reap(), { requeued: 0, interrupted: 1 });
  const terminal = f.job(first.id);
  const releasedAt = f.releasedAt(first.id);
  assert.equal(f.interruptions(first.id), 0);
  assert.deepEqual(f.schedulingReceipts(first.id), []);
  f.elapse(15_001);
  const firstObservation = f.now();
  await f.tick();
  const waiting = {
    finding: 'suspected',
    attempts: [1],
    finalizers: 0,
    budget: [1, 0],
  };
  assert.deepEqual(f.snapshot(finding), waiting);
  assert.equal(intentOutcome(), 'pending');
  const receipts = f.schedulingReceipts(first.id);
  assert.equal(
    receipts.filter(({ redacted_summary: r }) => r.cleaned).length,
    1,
  );
  assert.deepEqual(
    receipts.flatMap(({ redacted_summary: r, created_at }) =>
      r.retry?.deadlineMs === undefined
        ? []
        : [{ deadlineMs: r.retry.deadlineMs, created_at, fence: r.fence }],
    ),
    [
      {
        deadlineMs: firstObservation + 15_000,
        created_at: new Date(firstObservation).toISOString(),
        fence: String(terminal.fencing_token),
      },
    ],
  );
  f.elapse(14_999);
  await f.tick();
  assert.deepEqual(f.snapshot(finding), waiting);
  assert.deepEqual(f.schedulingReceipts(first.id), receipts);
  settle('succeeded');
  await f.tick();
  f.elapse(2);
  await f.tick();
  assert.deepEqual(f.snapshot(finding), {
    ...waiting,
    attempts: [1, 2],
    budget: [1, 1],
  });
  assert.deepEqual(f.job(first.id), terminal);
  assert.equal(f.releasedAt(first.id), releasedAt);
  assert.equal(f.interruptions(first.id), 1);
});

// Review p156 / P5: a list-page 新建* entry stays a classified create write at
// grant time and keeps that classification. When the browser proves the click
// used no write channel, the intent settles as succeeded and is only marked
// "no write observed": it is not a hold and the ledger count excludes it, but
// replay safety, retries and model-outage deferral still see a write.
test('P5: a create entry with browser proof of no write is marked, not reclassified; without proof it is an ordinary write', async (t) => {
  const entry = (nodeId, name) => ({
    nodeId,
    frameId: 'main',
    role: 'button',
    name,
    text: name,
    visible: true,
    enabled: true,
    inputType: 'button',
  });
  const f = grantFixture(t, [
    entry('new_agent', '新建Agent'),
    entry('new_workflow', '新建Workflow'),
    entry('new_task', '新建任务'),
  ]);
  const record = (lane, grant, status, noWriteObserved) =>
    f.coordinator.recordAction(
      lane.scope,
      lane.proof,
      grant,
      status,
      null,
      [],
      undefined,
      undefined,
      noWriteObserved,
    );
  const lane = f.forCase();
  for (const index of [2, 3, 4]) {
    const grant = await lane.activate(index);
    // The grant stays conservative: classified, case-bound, held while pending.
    assert.equal(grant.businessWriteKind, 'create');
    assert.equal(
      (await readCaseWriteHolds(f.client, f.run, [lane.definition.id])).get(
        lane.definition.id,
      ).pending.kind,
      'create',
    );
    await record(lane, grant, 'succeeded', true);
    const intent = f.intents.get(grant.id);
    assert.equal(intent.outcome, 'succeeded');
    // Still a write for replay safety, retries and model-outage deferral.
    assert.equal(intent.business_write_kind, 'create');
    assert.equal(intent.write_observation, 'none_observed');
    const step = f.steps.get(grant.step.id).step;
    assert.equal(step.status, 'succeeded');
    assert.equal(step.summary, NO_WRITE_OBSERVED_SUMMARY);
    assert.equal(
      (await readCaseWriteHolds(f.client, f.run, [lane.definition.id])).size,
      0,
      'a settled intent is not a hold: the case is not interrupted',
    );
  }
  // The case continues (e.g. 取消 and a later real 保存) without a hold.
  const save = await lane.save();
  assert.equal(save.businessWriteKind, 'save');

  // Without the proof, a succeeded create is an ordinary write (no marker).
  const other = f.forCase();
  const kept = await other.activate(2);
  await record(other, kept, 'succeeded', undefined);
  assert.equal(f.intents.get(kept.id).business_write_kind, 'create');
  assert.equal(f.intents.get(kept.id).write_observation, undefined);
  assert.equal(f.steps.get(kept.step.id).step.summary, 'Browser succeeded');

  // The proof never applies to an ambiguous failure: it stays unknown.
  const third = f.forCase();
  const failed = await third.activate(3);
  await record(third, failed, 'failed', true);
  assert.equal(f.intents.get(failed.id).outcome, 'unknown');
  assert.equal(f.intents.get(failed.id).write_observation, undefined);
  await assert.rejects(third.activate.bind(third, 0), {
    code: 'ACTION_OUTCOME_UNKNOWN',
  });

  // Explorers are still refused before any click: no case, no create.
  const explorer = f.forCase(null, { role: 'explorer', stage: 'explore' });
  await assert.rejects(explorer.activate.bind(explorer, 2), {
    code: 'BUSINESS_WRITE_REQUIRES_CASE',
  });
});
