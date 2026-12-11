// Exercise the actual session finalizer, planner and action admission against
// production ledger reads. SQLite evaluates the relation/hold predicates on
// the documents written by the service; unrelated SQL uses a local fixture.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { hashPayload } from '@localqa/storage';
import { candidate, proposal, sessionFixture } from './fixtures/session.mjs';

function recurrenceLedger(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE run_cases(id TEXT PRIMARY KEY,project_id TEXT,run_id TEXT,document TEXT,frozen INTEGER NOT NULL);
    CREATE TABLE case_attempts(id TEXT PRIMARY KEY,project_id TEXT,run_id TEXT,case_id TEXT,status TEXT,started_at TEXT,finished_at TEXT);
    CREATE TABLE findings(id TEXT PRIMARY KEY,project_id TEXT,run_id TEXT,case_id TEXT,original_attempt_id TEXT,document TEXT);
    CREATE TABLE run_sessions(project_id TEXT,run_id TEXT,document TEXT,PRIMARY KEY(project_id,run_id));
    CREATE TABLE run_events(project_id TEXT,run_id TEXT,seq INTEGER,type TEXT,payload TEXT,PRIMARY KEY(run_id,seq));
    CREATE TABLE jobs(id TEXT PRIMARY KEY,project_id TEXT,run_id TEXT,case_id TEXT);
    CREATE TABLE steps(id TEXT PRIMARY KEY,project_id TEXT,run_id TEXT,task_id TEXT,action_id TEXT,seq INTEGER,document TEXT);
    CREATE TABLE action_intents(id TEXT PRIMARY KEY,project_id TEXT,run_id TEXT,task_id TEXT,auth_session_id TEXT,tool_call TEXT,outcome TEXT);
  `);
  db.exec(
    readFileSync(
      new URL(
        '../../storage/migrations/046_business_write_intents.sql',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  function attach({ client, state, run }) {
    const query = client.query.bind(client);
    client.query = async (sql, params = []) => {
      if (!sql.includes('a.business_write_kind AS kind')) {
        const result = await query(sql, params);
        if (sql.startsWith('UPDATE run_sessions SET document=$3'))
          db.prepare('INSERT OR REPLACE INTO run_sessions VALUES(?,?,?)').run(
            params[0],
            params[1],
            JSON.stringify(state.session),
          );
        if (sql.startsWith('INSERT INTO run_events('))
          db.prepare('INSERT INTO run_events VALUES(?,?,?,?,?)').run(
            ...params.slice(0, 4),
            JSON.stringify(params[4]),
          );
        return result;
      }
      const attempted = new Set(state.attempts.map(({ caseId }) => caseId));
      for (const c of state.cases.values())
        db.prepare('INSERT OR REPLACE INTO run_cases VALUES(?,?,?,?,?)').run(
          c.id,
          c.projectId,
          c.runId,
          JSON.stringify(c),
          Number(attempted.has(c.id)),
        );
      for (const a of state.attempts) {
        const c = state.cases.get(a.caseId);
        db.prepare(
          'INSERT OR REPLACE INTO case_attempts VALUES(?,?,?,?,?,?,?)',
        ).run(
          a.id,
          c.projectId,
          c.runId,
          c.id,
          a.verdict ? 'completed' : 'running',
          a.verdict?.createdAt ?? '2026-01-01T00:00:00Z',
          a.verdict?.createdAt ?? null,
        );
      }
      for (const {
        document,
        case_id,
        original_attempt_id,
      } of state.findings.values())
        db.prepare('INSERT OR REPLACE INTO findings VALUES(?,?,?,?,?,?)').run(
          document.id,
          run.projectId,
          document.runId,
          case_id,
          original_attempt_id,
          JSON.stringify(document),
        );
      const adapted = sql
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
        .replaceAll('::jsonb', '')
        .replaceAll('jsonb_typeof(', 'json_type(')
        .replaceAll('jsonb_array_elements(', 'json_each(')
        .replaceAll(
          /(f|child)\.document->'caseIds' \? c\.id/g,
          "EXISTS (SELECT 1 FROM json_each($1.document,'$.caseIds') WHERE CASE WHEN json_type($1.document,'$.caseIds')='object' THEN key=c.id ELSE type='text' AND value=c.id END)",
        )
        .replaceAll(
          'ret.value->>',
          "(CASE WHEN ret.type='object' THEN ret.value ELSE '{}' END)->>",
        );
      const rows = db
        .prepare(adapted)
        .all(
          Object.fromEntries(
            params.map((value, i) => [
              String(i + 1),
              Array.isArray(value) ? JSON.stringify(value) : value,
            ]),
          ),
        );
      return { rows, rowCount: rows.length };
    };
  }
  function insertWrite(c, outcome) {
    const taskId = randomUUID();
    const intentId = randomUUID();
    db.prepare('INSERT OR IGNORE INTO run_cases VALUES(?,?,?,?,0)').run(
      c.id,
      c.projectId,
      c.runId,
      JSON.stringify(c),
    );
    db.prepare('INSERT INTO jobs VALUES(?,?,?,?)').run(
      taskId,
      c.projectId,
      c.runId,
      c.id,
    );
    db.prepare('INSERT INTO action_intents VALUES(?,?,?,?,?,?,?,?)').run(
      intentId,
      c.projectId,
      c.runId,
      taskId,
      null,
      '{"name":"click"}',
      outcome,
      'save',
    );
    return { taskId, intentId };
  }
  return { db, attach, insertWrite };
}

function recurrenceFixture(t) {
  const retest = sessionFixture();
  const past = (patch) => {
    const runId = randomUUID();
    return retest.addFinding(retest.addCase('not_run', { runId }), {
      runId,
      ...patch,
    });
  };
  const historical = past();
  const closed = past({
    triageDisposition: 'closed',
    knownFindingId: historical.id,
  });
  const b = retest.addCase('issue_found', { retestOf: closed.id });
  const g = retest.addFinding(b);
  const ordinary = retest.addFinding(retest.addCase('not_run'), {
    recurrenceOf: closed.id,
  });
  retest.state.session.retests = [
    {
      findingId: closed.id,
      title: closed.title,
      caseId: b.definition.id,
      outcome: 'pending',
      recurrenceFindingId: null,
    },
  ];
  const ledger = recurrenceLedger(t);
  const { db } = ledger;
  ledger.attach(retest);
  const readStored = () =>
    JSON.parse(
      db
        .prepare(
          'SELECT document FROM run_sessions WHERE project_id=? AND run_id=?',
        )
        .get(retest.run.projectId, retest.run.id).document,
    ).retests;
  return { ...ledger, retest, historical, closed, b, g, ordinary, readStored };
}

async function publishRecurrence(t) {
  const fixture = recurrenceFixture(t);
  const { retest, historical, closed, b, g, readStored } = fixture;
  await retest.agent.finishRun(retest.client, retest.run, 'normal');
  const published = [
    {
      findingId: closed.id,
      title: closed.title,
      caseId: b.definition.id,
      outcome: 'recurred',
      verdictId: b.verdict.id,
      recurrenceFindingId: g.id,
    },
  ];
  assert.deepEqual(readStored(), published);
  assert.equal(
    retest.state.findings.get(g.id).document.recurrenceOf,
    historical.id,
  );
  return { ...fixture, published };
}

test('the finalizer’s published recurrence reaches live planning without replacing the historical triage link', async (t) => {
  const {
    retest,
    historical,
    closed,
    g,
    ordinary,
    published,
    readStored,
    db,
    attach,
    insertWrite,
  } = await publishRecurrence(t);
  const peer = {
    id: randomUUID(),
    projectId: retest.run.projectId,
    runId: randomUUID(),
    retestOf: closed.id,
  };
  const { intentId } = insertWrite(peer, 'pending');

  for (const outcome of ['pending', 'unknown']) {
    db.prepare('UPDATE action_intents SET outcome=? WHERE id=?').run(
      outcome,
      intentId,
    );
    const next = sessionFixture({ phase: 'plan', projectId: peer.projectId });
    Object.assign(next.run.effectiveConfig, {
      taskIntent: 'reproduce',
      actionPolicy: 'approved_workflows',
      writeScope: ['https://fixture.test/'],
      retestFindingIds: [g.id, ordinary.id],
    });
    next.state.findings = new Map(retest.state.findings);
    attach(next);
    const context = await next.agent.context(next.client, next.run);
    assert.equal(context.retestWriteHolds[g.id][outcome].sourceCaseId, peer.id);
    assert.equal(context.retestWriteHolds[ordinary.id], undefined);
    await next.agent.applyPlan(
      next.client,
      next.run,
      next.manager,
      proposal({
        cases: [
          {
            ...candidate('再次复测', 'https://fixture.test/held', '点击保存'),
            retestOf: g.id,
          },
          {
            ...candidate('独立关联', 'https://fixture.test/clear'),
            retestOf: ordinary.id,
          },
        ],
      }),
    );
    assert.deepEqual(
      next.state.enqueued.map(
        ({ case_id }) => next.state.cases.get(case_id).retestOf,
      ),
      [ordinary.id],
    );
    assert.deepEqual(
      next.state.session.retests.map(({ findingId }) => findingId),
      [ordinary.id],
    );
  }
  // Keeping the new peer on hold must not turn the already-published B
  // recurrence into inconclusive evidence in its own report/event.
  await retest.agent.finishRun(retest.client, retest.run, 'normal');
  assert.deepEqual(readStored(), published);
  assert.deepEqual(
    retest.state.events.findLast(({ type }) => type === 'session.updated')
      .payload.retests,
    published,
  );
  assert.equal(
    retest.state.findings.get(g.id).document.recurrenceOf,
    historical.id,
  );
});

function saveGrants({ coordinator, client, run, state, addJob, addCase }) {
  const snapshot = {
    snapshotId: randomUUID(),
    pageId: randomUUID(),
    displayUrl: run.targetUrl,
    redacted: true,
    nodes: [
      {
        nodeId: 'save_button',
        frameId: 'main',
        role: 'button',
        name: '保存',
        text: '保存',
        visible: true,
        enabled: true,
        inputType: 'button',
      },
    ],
  };
  const resultHash = hashPayload({
    status: 'succeeded',
    snapshot,
    evidence: [],
  });
  let reservations = 0;
  let intents = 0;
  coordinator.validateLease = async (_client, _scope, proof) => ({
    run,
    job: state.jobs.get(proof.taskId),
  });
  coordinator.reserve = async () => ({
    id: randomUUID(),
    count: ++reservations,
  });
  const query = client.query.bind(client);
  const rows = (items = []) => ({ rows: items, rowCount: items.length });
  client.query = (sql, params) => {
    if (
      sql.includes("SELECT document->>'retestOf' AS finding_id FROM run_cases")
    ) {
      const [projectId, runId, caseId] = params;
      const c = state.cases.get(caseId);
      return rows(
        c?.projectId === projectId && c.runId === runId
          ? [{ finding_id: c.retestOf ?? null }]
          : [],
      );
    }
    if (sql.startsWith('SELECT document FROM run_cases WHERE id=$1'))
      return rows([{ document: state.cases.get(params[0]) }]);
    if (sql.includes('SELECT document FROM page_snapshots'))
      return rows([{ document: snapshot }]);
    if (sql.includes('SELECT document,auth_session_id FROM page_snapshots'))
      return rows([{ document: snapshot, auth_session_id: null }]);
    if (sql.includes('SELECT i.result_hash FROM action_intents'))
      return rows([{ result_hash: resultHash }]);
    if (sql.includes('SELECT count(*)::integer n FROM action_intents'))
      return rows([{ n: 0 }]);
    if (sql.includes('SELECT COALESCE(max(seq)')) return rows([{ n: 1 }]);
    if (sql.startsWith('INSERT INTO action_intents(')) {
      intents++;
      return rows();
    }
    if (sql.startsWith('INSERT INTO steps(')) return rows();
    return query(sql, params);
  };
  const save = (retestOf) => {
    const { definition } = addCase('not_run', {
      retestOf,
      requiresLogin: false,
    });
    const job = addJob(definition.id, { status: 'running' });
    return coordinator.grantAction(
      { projectId: run.projectId, workerId: job.worker_id },
      {
        taskId: job.id,
        fencingToken: 1,
        leaseToken: 'fixture',
        contextVersion: run.contextVersion,
      },
      {
        name: 'click',
        args: {
          target: {
            snapshotId: snapshot.snapshotId,
            pageId: snapshot.pageId,
            nodeId: 'save_button',
          },
        },
      },
    );
  };
  return { save, counts: () => [reservations, intents] };
}

test('an unpublished occurrence is held at plan admission and at Coordinator Save', async (t) => {
  const { retest, closed, b, g, ordinary, attach, insertWrite, readStored } =
    recurrenceFixture(t);
  const peer = {
    id: randomUUID(),
    projectId: retest.run.projectId,
    runId: randomUUID(),
    retestOf: closed.id,
  };
  const { taskId } = insertWrite(peer, 'unknown');
  await retest.agent.finishRun(retest.client, retest.run, 'normal');
  assert.deepEqual(readStored(), [
    {
      findingId: closed.id,
      title: closed.title,
      caseId: b.definition.id,
      outcome: 'inconclusive',
      verdictId: b.verdict.id,
      recurrenceFindingId: null,
    },
  ]);
  assert.equal(
    retest.state.findings.get(g.id).document.recurrenceOf,
    undefined,
  );
  assert.equal(
    retest.state.events.some(
      ({ type, payload }) =>
        type === 'session.updated' &&
        payload.retests?.some(({ outcome }) => outcome === 'recurred'),
    ),
    false,
  );

  const next = sessionFixture({ phase: 'plan', projectId: peer.projectId });
  Object.assign(next.run.effectiveConfig, {
    taskIntent: 'reproduce',
    actionPolicy: 'approved_workflows',
    writeScope: ['https://fixture.test/'],
    retestFindingIds: [g.id, ordinary.id],
  });
  next.state.findings = new Map(retest.state.findings);
  attach(next);
  const context = await next.agent.context(next.client, next.run);
  assert.equal(context.retestWriteHolds?.[ordinary.id], undefined);
  await next.agent.applyPlan(
    next.client,
    next.run,
    next.manager,
    proposal({
      cases: [
        {
          ...candidate(
            '再查原来的异常',
            'https://fixture.test/held',
            '点击保存',
          ),
          retestOf: g.id,
        },
        {
          ...candidate('独立校验', 'https://fixture.test/clear', '点击保存'),
          retestOf: ordinary.id,
        },
      ],
    }),
  );
  const grants = saveGrants(next);
  const [admission] = await Promise.allSettled([grants.save(g.id)]);
  assert.deepEqual(
    {
      holdTask: context.retestWriteHolds?.[g.id]?.unknown?.taskId,
      dispatched: next.state.enqueued.map(
        ({ case_id }) => next.state.cases.get(case_id).retestOf,
      ),
      retests: next.state.session.retests.map(({ findingId }) => findingId),
      grant:
        admission.status === 'rejected'
          ? admission.reason.code
          : admission.value.businessWriteKind,
      reservationsAndIntents: grants.counts(),
    },
    {
      holdTask: taskId,
      dispatched: [ordinary.id],
      retests: [ordinary.id],
      grant: 'ACTION_OUTCOME_UNKNOWN',
      reservationsAndIntents: [0, 0],
    },
  );
  assert.ok(admission.reason.message.includes(taskId));
  assert.equal((await grants.save(ordinary.id)).businessWriteKind, 'save');
  assert.deepEqual(grants.counts(), [1, 1]);
});

test('a verified descendant hold denies Coordinator Save through the older Finding without rewriting the retest', async (t) => {
  const {
    retest,
    closed,
    g,
    ordinary,
    published,
    readStored,
    db,
    attach,
    insertWrite,
  } = await publishRecurrence(t);
  const peer = {
    id: randomUUID(),
    projectId: retest.run.projectId,
    runId: randomUUID(),
    retestOf: g.id,
  };
  const { taskId, intentId } = insertWrite(peer, 'unknown');
  const next = sessionFixture({ projectId: peer.projectId });
  Object.assign(next.run.effectiveConfig, {
    actionPolicy: 'approved_workflows',
    writeScope: ['https://fixture.test/'],
  });
  attach(next);
  const grants = saveGrants(next);
  await assert.rejects(
    grants.save(g.id),
    (error) =>
      error.code === 'ACTION_OUTCOME_UNKNOWN' && error.message.includes(taskId),
  );
  const [older] = await Promise.allSettled([grants.save(closed.id)]);
  assert.deepEqual(
    [
      older.status === 'rejected'
        ? older.reason.code
        : older.value.businessWriteKind,
      ...grants.counts(),
    ],
    ['ACTION_OUTCOME_UNKNOWN', 0, 0],
  );
  assert.ok(older.reason.message.includes(taskId));

  db.prepare('UPDATE action_intents SET outcome=? WHERE id=?').run(
    'pending',
    intentId,
  );
  await assert.rejects(grants.save(g.id), { code: 'ACTION_WRITE_PENDING' });
  await assert.rejects(grants.save(closed.id), {
    code: 'ACTION_WRITE_PENDING',
  });
  assert.deepEqual(grants.counts(), [0, 0]);
  assert.equal((await grants.save(ordinary.id)).businessWriteKind, 'save');
  assert.deepEqual(grants.counts(), [1, 1]);

  await retest.agent.finishRun(retest.client, retest.run, 'normal');
  assert.deepEqual(readStored(), published);
  assert.deepEqual(
    retest.state.events.findLast(({ type }) => type === 'session.updated')
      .payload.retests,
    published,
  );
});

test('Coordinator denies Save after conclude clears the current verified recurrence', async (t) => {
  const {
    retest,
    historical,
    closed,
    b,
    g,
    ordinary,
    published,
    readStored,
    db,
    attach,
    insertWrite,
  } = await publishRecurrence(t);
  const storedEvents = () =>
    db
      .prepare(
        "SELECT seq,payload FROM run_events WHERE project_id=? AND run_id=? AND type='session.updated' ORDER BY seq",
      )
      .all(retest.run.projectId, retest.run.id);
  const [verified] = storedEvents();
  assert.deepEqual(JSON.parse(verified.payload).retests, published);

  // This is F's originating case, not just a later retest peer. Report scope
  // must still invalidate B's current assertion without erasing its past edge.
  const { taskId } = insertWrite(
    retest.state.cases.get(closed.caseIds[0]),
    'unknown',
  );
  await retest.agent.conclude(retest.client, retest.run, {
    overview: '结束复测',
    caseComments: [],
    coverageGaps: [],
  });
  const inconclusive = [
    { ...published[0], outcome: 'inconclusive', recurrenceFindingId: null },
  ];
  assert.deepEqual(readStored(), inconclusive);
  const [first, latest] = storedEvents();
  assert.deepEqual(first, verified);
  assert.deepEqual(JSON.parse(latest.payload).retests, inconclusive);
  assert.deepEqual(retest.currentCase(b.definition), b);
  assert.equal(
    retest.state.findings.get(g.id).document.recurrenceOf,
    historical.id,
  );

  const next = sessionFixture({ projectId: retest.run.projectId });
  Object.assign(next.run.effectiveConfig, {
    actionPolicy: 'approved_workflows',
    writeScope: ['https://fixture.test/'],
  });
  attach(next);
  const grants = saveGrants(next);
  await assert.rejects(
    grants.save(g.id),
    (error) =>
      error.code === 'ACTION_OUTCOME_UNKNOWN' && error.message.includes(taskId),
  );
  assert.deepEqual(grants.counts(), [0, 0]);
  assert.equal((await grants.save(ordinary.id)).businessWriteKind, 'save');
  assert.deepEqual(grants.counts(), [1, 1]);
});
