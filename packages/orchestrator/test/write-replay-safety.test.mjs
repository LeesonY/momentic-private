// Pure Node: execute the real ledger predicates in SQLite (PG syntax adapted)
// and real Coordinator admission/settlement over file-local fixtures.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  hashPayload,
  readCaseWriteHolds,
  readFindingWriteHolds,
} from '@localqa/storage';
import { sessionFixture } from './fixtures/session.mjs';

const rows = (items = []) => ({ rows: items, rowCount: items.length });
const migration = readFileSync(
  new URL(
    '../../storage/migrations/046_business_write_intents.sql',
    import.meta.url,
  ),
  'utf8',
);

function writeLedger(t, fixture = sessionFixture({ phase: 'execute' })) {
  const { run, client, state } = fixture;
  run.effectiveConfig.actionPolicy = 'approved_workflows';
  run.effectiveConfig.writeScope = ['https://fixture.test/'];
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE run_cases(id PRIMARY KEY,project_id,run_id,document);
    CREATE TABLE findings(id,project_id,run_id,case_id,document);
    CREATE TABLE jobs(id PRIMARY KEY,project_id,run_id,case_id);
    CREATE TABLE steps(id,project_id,run_id,task_id,action_id,seq,document);
    CREATE TABLE action_intents(id PRIMARY KEY,project_id,run_id,task_id,auth_session_id,tool_call,outcome);
  `);
  db.exec(migration);
  const addCaseRow = (definition) =>
    db
      .prepare('INSERT OR REPLACE INTO run_cases VALUES(?,?,?,?)')
      .run(
        definition.id,
        definition.projectId,
        definition.runId,
        JSON.stringify(definition),
      );
  const addJobRow = (id, caseId, projectId, runId) =>
    db
      .prepare('INSERT OR IGNORE INTO jobs VALUES(?,?,?,?)')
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
    db.prepare('INSERT INTO action_intents VALUES(?,?,?,?,?,?,?,?)').run(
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
      .prepare('INSERT INTO findings VALUES(?,?,?,?,?)')
      .run(
        finding,
        source.projectId,
        source.runId,
        source.id,
        JSON.stringify({ caseIds, ...metadata }),
      );
  const original = client.query.bind(client);
  client.query = async (sql, params = []) => {
    if (
      !sql.includes('a.business_write_kind AS kind') &&
      !sql.includes('SELECT a.subject_id,a.finding_id,m.member_id')
    )
      return original(sql, params);
    for (const c of state.cases.values()) addCaseRow(c);
    const sqlite = sql
      .replace(
        /=ANY\((\$[234])::uuid\[\]\)/g,
        ' IN (SELECT value FROM json_each($1))',
      )
      .replaceAll('::uuid[]', '')
      .replaceAll('::text', '')
      .replace(
        "f.document->'caseIds' ? c.id",
        "EXISTS (SELECT 1 FROM json_each(f.document,'$.caseIds') WHERE value=c.id)",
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
      const [, , taskId, stepId] = params;
      const { step, actionId } = steps.get(stepId);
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
      const [id, outcome, result_hash] = params;
      Object.assign(intents.get(id), { outcome, result_hash });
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
      record: (grant, outcome, code, noDispatch) =>
        coordinator.recordAction(
          scope,
          proof,
          grant,
          outcome,
          null,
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
  const samples = [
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
      null,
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
        await f.coordinator.retryReproduction(f.client, f.run, retry, {
          code: 'TASK_INTERRUPTED',
          detail: 'interrupted',
        }),
        false,
      );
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
