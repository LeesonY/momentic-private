// Execute the actual storage predicates in SQLite, adapting only PG arrays,
// casts and JSONB operators/functions. No PG, network or SQL-result stubs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  caseWriteHoldNote,
  readCaseWriteHolds,
  readFindingSourceWriteHolds,
  readFindingWriteHolds,
  resolveFindingGroups,
} from '../dist/index.js';

const migration = readFileSync(
  new URL('../migrations/046_business_write_intents.sql', import.meta.url),
  'utf8',
);

function ledger(t) {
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
  db.exec(migration);
  const client = {
    async query(sql, params) {
      const adapted = sql
        .replace(
          /=ANY\((\$[234])::uuid\[\]\)/g,
          ' IN (SELECT value FROM json_each($1))',
        )
        .replace(
          /=ANY\(ARRAY\(([\s\S]*?\n[ \t]*)\)\)(?=\n[ \t]*\), sources AS)/g,
          ' IN ($1)',
        )
        .replaceAll('::uuid[]', '')
        .replaceAll('::text', '')
        .replaceAll(
          /(f|child)\.document->'caseIds' \? c\.id/g,
          "EXISTS (SELECT 1 FROM json_each($1.document,'$.caseIds') WHERE CASE WHEN json_type($1.document,'$.caseIds')='object' THEN key=c.id ELSE type='text' AND value=c.id END)",
        )
        .replaceAll(
          /jsonb_typeof\((f|child)\.document->'caseIds'\)/g,
          "json_type($1.document,'$.caseIds')",
        )
        .replaceAll('jsonb_typeof(', 'json_type(')
        .replaceAll('::jsonb', '')
        .replaceAll('jsonb_array_elements(', 'json_each(')
        // SQLite json_each.value unquotes strings; PG's JSONB value does not.
        .replaceAll(
          'ret.value->>',
          "(CASE WHEN ret.type='object' THEN ret.value ELSE '{}' END)->>",
        );
      const bindings = Object.fromEntries(
        params.map((value, i) => [
          String(i + 1),
          Array.isArray(value) ? JSON.stringify(value) : value,
        ]),
      );
      // Every real query must be read-only, including the recursive resolver.
      db.exec('PRAGMA query_only=ON');
      try {
        const rows = db.prepare(adapted).all(bindings);
        return { rows, rowCount: rows.length };
      } finally {
        db.exec('PRAGMA query_only=OFF');
      }
    },
  };
  const projectId = randomUUID();
  const run = (config = {}, project = projectId) => ({
    id: randomUUID(),
    projectId: project,
    effectiveConfig: {
      taskIntent: 'flow',
      actionPolicy: 'approved_workflows',
      ...config,
    },
  });
  function addCase(r, document = {}, { frozen = false } = {}) {
    const c = { id: randomUUID(), projectId: r.projectId, runId: r.id };
    db.prepare('INSERT INTO run_cases VALUES(?,?,?,?,?)').run(
      c.id,
      c.projectId,
      c.runId,
      JSON.stringify({ ...c, ...document }),
      Number(frozen),
    );
    return c;
  }
  function addAttempt(
    source,
    {
      status = 'completed',
      startedAt = '2026-01-01T00:00:00Z',
      finishedAt = '2026-01-01T00:00:01Z',
    } = {},
  ) {
    const id = randomUUID();
    db.prepare('INSERT INTO case_attempts VALUES(?,?,?,?,?,?,?)').run(
      id,
      source.projectId,
      source.runId,
      source.id,
      status,
      startedAt,
      finishedAt,
    );
    return id;
  }
  function addFinding(
    source,
    { id = randomUUID(), ...document } = {},
    originalAttemptId = null,
  ) {
    db.prepare('INSERT INTO findings VALUES(?,?,?,?,?,?)').run(
      id,
      source.projectId,
      source.runId,
      source.id,
      originalAttemptId,
      JSON.stringify({ caseIds: [source.id], ...document }),
    );
    return id;
  }
  function addIntent(
    source,
    {
      outcome = 'unknown',
      kind = 'save',
      toolName = 'click',
      authSessionId = null,
      createdAt = '2026-01-01T00:00:00Z',
      step = true,
      seq = 1,
      jobProjectId = source.projectId,
      jobRunId = source.runId,
      intentProjectId = jobProjectId,
      intentRunId = jobRunId,
    } = {},
  ) {
    const id = randomUUID();
    const taskId = randomUUID();
    const stepId = step ? randomUUID() : null;
    db.prepare('INSERT INTO jobs VALUES(?,?,?,?)').run(
      taskId,
      jobProjectId,
      jobRunId,
      source.id,
    );
    db.prepare('INSERT INTO action_intents VALUES(?,?,?,?,?,?,?,?)').run(
      id,
      intentProjectId,
      intentRunId,
      taskId,
      authSessionId,
      JSON.stringify({ name: toolName }),
      outcome,
      kind,
    );
    if (stepId)
      db.prepare('INSERT INTO steps VALUES(?,?,?,?,?,?,?)').run(
        stepId,
        intentProjectId,
        intentRunId,
        taskId,
        id,
        seq,
        JSON.stringify({ createdAt }),
      );
    return {
      id,
      action: {
        taskId,
        stepId,
        seq: step ? seq : null,
        toolName,
        kind,
        sourceRunId: source.runId,
        sourceCaseId: source.id,
      },
    };
  }
  function settle(intent, outcome) {
    db.prepare('UPDATE action_intents SET outcome=? WHERE id=?').run(
      outcome,
      intent.id,
    );
  }
  function putRetests(r, retests) {
    db.prepare('INSERT OR REPLACE INTO run_sessions VALUES(?,?,?)').run(
      r.projectId,
      r.id,
      JSON.stringify({ retests }),
    );
  }
  function deleteSession(r) {
    db.prepare('DELETE FROM run_sessions WHERE project_id=? AND run_id=?').run(
      r.projectId,
      r.id,
    );
  }
  function addRetestEvent(r, seq, retests, type = 'session.updated') {
    db.prepare('INSERT INTO run_events VALUES(?,?,?,?,?)').run(
      r.projectId,
      r.id,
      seq,
      type,
      JSON.stringify({ retests }),
    );
  }
  return {
    client,
    projectId,
    run,
    addCase,
    addAttempt,
    addFinding,
    addIntent,
    settle,
    putRetests,
    deleteSession,
    addRetestEvent,
  };
}

test('only classified pending/unknown holds the owning case; old NULL, resolved actions and other cases are isolated', async (t) => {
  const f = ledger(t);
  const run = f.run();
  const a = f.addCase(run);
  const sibling = f.addCase(run);
  const finding = f.addFinding(a);
  for (const outcome of [
    'pending',
    'unknown',
    'failed',
    'cancelled',
    'succeeded',
  ])
    f.addIntent(a, { outcome, kind: null });
  for (const outcome of ['failed', 'cancelled', 'succeeded'])
    f.addIntent(a, { outcome });
  f.addIntent(a, { kind: null, authSessionId: randomUUID() });
  assert.equal((await readCaseWriteHolds(f.client, run)).size, 0);
  assert.equal((await readFindingWriteHolds(f.client, run, [finding])).size, 0);

  f.addIntent(a, { createdAt: '2026-01-01T00:00:00Z' });
  const latest = f.addIntent(a, {
    kind: 'delete',
    seq: 8,
    createdAt: '2026-01-03T00:00:00Z',
  });
  // A more recent successful attempt cannot erase an earlier unresolved row.
  f.addIntent(a, { outcome: 'succeeded', createdAt: '2026-01-04T00:00:00Z' });
  const pending = f.addIntent(a, {
    outcome: 'pending',
    toolName: 'press',
    kind: 'send',
    step: false,
  });
  const expected = { unknown: latest.action, pending: pending.action };
  assert.deepEqual(
    await readCaseWriteHolds(f.client, run),
    new Map([[a.id, expected]]),
  );
  assert.deepEqual(
    await readCaseWriteHolds(f.client, run, [a.id.toUpperCase()]),
    new Map([[a.id, expected]]),
  );
  assert.equal((await readCaseWriteHolds(f.client, run, [sibling.id])).size, 0);
  assert.deepEqual(
    await readFindingWriteHolds(f.client, run, [finding]),
    new Map([[finding, expected]]),
  );
  assert.match(
    caseWriteHoldNote(expected),
    /结果未知，需人工核对.*第 8 步.*删除/,
  );
  assert.match(caseWriteHoldNote({ pending: pending.action }), /尚未结算/);
  assert.doesNotMatch(caseWriteHoldNote({ pending: pending.action }), /未知/);
  f.settle(pending, 'succeeded');
  assert.deepEqual(
    await readCaseWriteHolds(f.client, run),
    new Map([[a.id, { unknown: latest.action }]]),
  );
});

test('requested case, source references, jobs and intents remain scoped to their project/run', async (t) => {
  const f = ledger(t);
  const run = f.run();
  const foreignRun = f.run({}, randomUUID());
  const otherRun = f.run();
  const a = f.addCase(run);
  const sameProject = f.addCase(otherRun);
  const foreign = f.addCase(foreignRun);
  // Invalid JSON references must never pull in another run's or project's cases.
  const finding = f.addFinding(a, { caseIds: [sameProject.id, foreign.id] });
  const foreignFinding = f.addFinding(foreign);
  f.addIntent(sameProject);
  f.addIntent(foreign);
  // Deliberately inconsistent rows in this minimal schema exercise the join
  // predicates independently of PG's additional foreign-key protection.
  f.addIntent(a, { jobRunId: otherRun.id });
  f.addIntent(a, { jobProjectId: foreignRun.projectId });
  f.addIntent(a, { intentRunId: otherRun.id });
  f.addIntent(a, { intentProjectId: foreignRun.projectId });
  f.addIntent(f.addCase(foreignRun, { retestOf: finding }));
  assert.equal(
    (
      await readCaseWriteHolds(
        f.client,
        run,
        [a.id, sameProject.id, foreign.id],
        'decision',
      )
    ).size,
    0,
  );
  assert.equal(
    (await readFindingWriteHolds(f.client, run, [finding, foreignFinding]))
      .size,
    0,
  );
  assert.equal(
    (
      await readFindingSourceWriteHolds(f.client, run, [
        finding,
        foreignFinding,
      ])
    ).size,
    0,
  );
  const invalidLink = f.addCase(run, { retestOf: foreignFinding });
  assert.equal(
    (await readCaseWriteHolds(f.client, run, [invalidLink.id], 'admission'))
      .size,
    0,
  );
});

test('an exact persisted retest B pending/unknown holds the next retest decision and admission, not the earlier report', async (t) => {
  const f = ledger(t);
  const sourceRun = f.run();
  const a = f.addCase(sourceRun);
  const finding = f.addFinding(a);
  const unrelatedFinding = f.addFinding(f.addCase(sourceRun));
  f.addIntent(f.addCase(sourceRun)); // Unrelated source-run sibling.

  const earlierRun = f.run();
  const earlier = f.addCase(earlierRun, { retestOf: finding });
  const otherRetest = f.addCase(earlierRun, { retestOf: unrelatedFinding });
  const bRun = f.run();
  const b = f.addCase(bRun, { retestOf: finding.toUpperCase() });
  f.addIntent(f.addCase(bRun)); // Unrelated retest-run sibling.
  assert.equal(
    (await readFindingWriteHolds(f.client, sourceRun, [finding])).size,
    0,
  );
  assert.equal(
    (await readCaseWriteHolds(f.client, earlierRun, undefined, 'decision'))
      .size,
    0,
  );

  const pending = f.addIntent(b, { outcome: 'pending', kind: 'update' });
  for (const outcome of ['pending', 'unknown']) {
    if (outcome === 'unknown') f.settle(pending, outcome);
    const expected = { [outcome]: pending.action };
    assert.deepEqual(
      await readFindingWriteHolds(f.client, sourceRun, [
        finding,
        unrelatedFinding,
      ]),
      new Map([[finding, expected]]),
    );
    assert.equal(
      (await readFindingSourceWriteHolds(f.client, sourceRun, [finding])).size,
      0,
    );
    // Reports are tied to their own case and source evidence, never later peers.
    assert.equal((await readCaseWriteHolds(f.client, earlierRun)).size, 0);
    assert.equal(
      (await readCaseWriteHolds(f.client, earlierRun, [earlier.id], 'report'))
        .size,
      0,
    );
    assert.equal(
      (await readCaseWriteHolds(f.client, sourceRun, [a.id], 'decision')).size,
      0,
    );
    assert.deepEqual(
      await readCaseWriteHolds(f.client, bRun, [b.id], 'report'),
      new Map([[b.id, expected]]),
    );
    for (const scope of ['decision', 'admission'])
      assert.deepEqual(
        await readCaseWriteHolds(
          f.client,
          earlierRun,
          [earlier.id, otherRetest.id],
          scope,
        ),
        new Map([[earlier.id, expected]]),
      );
  }
  // Source evidence still matters to reports, independently of peer B.
  const sourcePending = f.addIntent(a, { outcome: 'pending' });
  assert.deepEqual(
    await readFindingSourceWriteHolds(f.client, sourceRun, [finding]),
    new Map([[finding, { pending: sourcePending.action }]]),
  );
  assert.deepEqual(
    await readCaseWriteHolds(f.client, earlierRun),
    new Map([[earlier.id, { pending: sourcePending.action }]]),
  );
  assert.deepEqual(
    await readFindingWriteHolds(f.client, sourceRun, [finding]),
    new Map([
      [finding, { pending: sourcePending.action, unknown: pending.action }],
    ]),
  );
});

test('live recurrence admission and decisions see the exact earlier retest peer, never attribute it to a report', async (t) => {
  const f = ledger(t);
  const sourceRun = f.run();
  const source = f.addCase(sourceRun);
  const original = f.addFinding(source);
  const oldAlias = f.addFinding(f.addCase(sourceRun), {
    duplicateOf: original.toUpperCase(),
  });
  const bRun = f.run();
  const b = f.addCase(bRun, { retestOf: oldAlias.toUpperCase() });
  const keptOrigin = f.addCase(bRun);
  const retained = f.addFinding(keptOrigin, { caseIds: [keptOrigin.id, b.id] });
  // A merged occurrence keeps its own recurrence record and owning case.
  const g = f.addFinding(b, {
    duplicateOf: retained,
    recurrenceOf: original.toUpperCase(),
  });
  const next = f.run({ taskIntent: 'reproduce', retestFindingIds: [retained] });
  const linked = f.addCase(next, { retestOf: g });
  const smoke = f.addCase(next);
  const cRun = f.run();
  const c = f.addCase(cRun, { retestOf: original });
  f.addIntent(f.addCase(cRun), { createdAt: '2026-01-05T00:00:00Z' });

  assert.equal((await readFindingWriteHolds(f.client, next, [g])).size, 0);
  const unsettled = f.addIntent(c, { outcome: 'pending', kind: 'update' });
  for (const outcome of ['pending', 'unknown']) {
    f.settle(unsettled, outcome);
    const expected = { [outcome]: unsettled.action };
    for (const scope of ['admission', 'decision']) {
      assert.deepEqual(
        await readFindingWriteHolds(
          f.client,
          next,
          [original, oldAlias, g.toUpperCase(), retained],
          scope,
        ),
        new Map([original, oldAlias, g, retained].map((id) => [id, expected])),
      );
      assert.deepEqual(
        await readCaseWriteHolds(f.client, bRun, undefined, scope),
        new Map([[b.id, expected]]),
      );
      assert.deepEqual(
        await readCaseWriteHolds(f.client, next, undefined, scope),
        new Map([
          [linked.id, expected],
          ...(scope === 'admission' ? [[smoke.id, expected]] : []),
        ]),
      );
    }
    assert.equal((await readCaseWriteHolds(f.client, bRun)).size, 0);
    assert.equal((await readCaseWriteHolds(f.client, next)).size, 0);
    assert.equal(
      (
        await readFindingSourceWriteHolds(f.client, next, [
          original,
          g,
          retained,
        ])
      ).size,
      0,
    );
  }
  const groups = await resolveFindingGroups(f.client, f.projectId, [
    g,
    oldAlias,
  ]);
  assert.deepEqual(
    groups,
    new Map([
      [
        oldAlias,
        { findingId: original, memberIds: [oldAlias, original].sort() },
      ],
      [g, { findingId: retained, memberIds: [g, retained].sort() }],
    ]),
  );
  f.settle(unsettled, 'succeeded');
  assert.equal((await readFindingWriteHolds(f.client, next, [g])).size, 0);
  const originalWrite = f.addIntent(source, { outcome: 'pending' });
  assert.deepEqual(
    await readFindingSourceWriteHolds(f.client, next, [original, g, retained]),
    new Map([[original, { pending: originalWrite.action }]]),
    'report scope does not add even non-peer recurrence ancestors',
  );
  assert.equal((await readCaseWriteHolds(f.client, next)).size, 0);
  const own = f.addIntent(b);
  assert.deepEqual(
    await readFindingSourceWriteHolds(f.client, next, [g, retained]),
    new Map([g, retained].map((id) => [id, { unknown: own.action }])),
    'the recurrence group’s own source is still report evidence',
  );
});

test('an unpublished completed origin reaches its frozen retest source only backward and only for live holds', async (t) => {
  const f = ledger(t);
  const prior = f.run();
  const original = f.addFinding(f.addCase(prior));
  const oldAlias = f.addFinding(f.addCase(prior), { duplicateOf: original });
  const bRun = f.run();
  const b = f.addCase(
    bRun,
    { retestOf: oldAlias.toUpperCase() },
    { frozen: true },
  );
  const attempt = f.addAttempt(b);
  f.addAttempt(b, { status: 'interrupted' });
  const retained = f.addFinding(f.addCase(bRun));
  const independent = f.addFinding(f.addCase(bRun), {
    knownFindingId: original,
  });
  const g = f.addFinding(b, { duplicateOf: retained }, attempt);
  const pendingRetest = {
    findingId: original,
    caseId: b.id,
    outcome: 'inconclusive',
    recurrenceFindingId: null,
  };
  f.putRetests(bRun, [pendingRetest]);
  f.addRetestEvent(bRun, 1, [pendingRetest]);
  const priorPeer = f.addIntent(f.addCase(f.run(), { retestOf: original }));
  const next = f.run();
  const retestF = f.addCase(next, { retestOf: original });
  const retestG = f.addCase(next, { retestOf: retained });
  f.addCase(next, { retestOf: independent });
  f.addCase(next);

  for (const outcome of ['pending', 'unknown']) {
    f.settle(priorPeer, outcome);
    const expected = { [outcome]: priorPeer.action };
    for (const scope of ['admission', 'decision']) {
      assert.deepEqual(
        await readFindingWriteHolds(
          f.client,
          next,
          [g, retained, independent],
          scope,
        ),
        new Map([
          [g, expected],
          [retained, expected],
        ]),
      );
      assert.deepEqual(
        await readCaseWriteHolds(f.client, next, undefined, scope),
        new Map([
          [retestF.id, expected],
          [retestG.id, expected],
        ]),
      );
    }
    assert.deepEqual(await readCaseWriteHolds(f.client, next), new Map());
    assert.deepEqual(
      await readFindingSourceWriteHolds(f.client, next, [
        original,
        g,
        retained,
      ]),
      new Map(),
    );
  }
  f.settle(priorPeer, 'succeeded');
  const descendantPeer = f.addIntent(f.addCase(f.run(), { retestOf: g }));
  for (const scope of ['admission', 'decision']) {
    assert.deepEqual(
      await readFindingWriteHolds(
        f.client,
        next,
        [original, oldAlias, g, retained, independent],
        scope,
      ),
      new Map([
        [g, { unknown: descendantPeer.action }],
        [retained, { unknown: descendantPeer.action }],
      ]),
      'unpublished origin is not a reverse recurrence proof',
    );
    assert.deepEqual(
      await readCaseWriteHolds(f.client, next, undefined, scope),
      new Map([[retestG.id, { unknown: descendantPeer.action }]]),
    );
  }
  assert.deepEqual(await readCaseWriteHolds(f.client, next), new Map());
  assert.deepEqual(
    await readFindingSourceWriteHolds(f.client, next, [original, g, retained]),
    new Map(),
  );
  assert.deepEqual(
    await resolveFindingGroups(f.client, f.projectId, [oldAlias, g]),
    new Map([
      [
        oldAlias,
        { findingId: original, memberIds: [original, oldAlias].sort() },
      ],
      [g, { findingId: retained, memberIds: [g, retained].sort() }],
    ]),
  );
});

test('unpublished origin cannot borrow a case, original attempt, or freeze from another row or JSON', async (t) => {
  const f = ledger(t);
  const original = f.addFinding(f.addCase(f.run()));
  const originRun = f.run();
  const frozen = (run) =>
    f.addCase(run, { retestOf: original }, { frozen: true });
  const b = frozen(originRun);
  const swapped = frozen(originRun);
  const incomplete = f.addCase(originRun, { retestOf: original, frozen: true });
  const unlinked = f.addCase(originRun, {}, { frozen: true });
  const foreign = frozen(f.run({}, randomUUID()));
  const otherRun = frozen(f.run());
  const validAttempt = f.addAttempt(b);
  const sourceCaseIds = { caseIds: [b.id] };
  const cycle = randomUUID();
  const sameRunPrior = f.addFinding(f.addCase(originRun));
  const sameRun = f.addCase(
    originRun,
    { retestOf: sameRunPrior },
    { frozen: true },
  );
  const invalid = new Map([
    ['swapped owning case', f.addFinding(swapped, sourceCaseIds, validAttempt)],
    [
      'merged only',
      f.addFinding(unlinked, sourceCaseIds, f.addAttempt(unlinked)),
    ],
    ['swapped original attempt', f.addFinding(b, {}, f.addAttempt(swapped))],
    [
      'cross-run attempt',
      f.addFinding(b, {}, f.addAttempt({ ...b, runId: otherRun.runId })),
    ],
    [
      'cross-project attempt',
      f.addFinding(b, {}, f.addAttempt({ ...b, projectId: foreign.projectId })),
    ],
    [
      'cross-run case',
      f.addFinding(
        { ...otherRun, runId: originRun.id },
        {},
        f.addAttempt(otherRun),
      ),
    ],
    [
      'cross-project case',
      f.addFinding(
        { ...foreign, projectId: originRun.projectId },
        {},
        f.addAttempt(foreign),
      ),
    ],
    [
      'unstarted placeholder',
      f.addFinding(b, {}, f.addAttempt(b, { startedAt: null })),
    ],
    [
      'unfinished origin',
      f.addFinding(b, {}, f.addAttempt(b, { finishedAt: null })),
    ],
    [
      'interrupted origin',
      f.addFinding(b, {}, f.addAttempt(b, { status: 'interrupted' })),
    ],
    ['unfrozen owner', f.addFinding(incomplete, {}, f.addAttempt(incomplete))],
    [
      'document attempt',
      f.addFinding(b, { originalAttemptId: validAttempt }, randomUUID()),
    ],
    [
      'historical link only',
      f.addFinding(
        unlinked,
        { knownFindingId: original },
        f.addAttempt(unlinked),
      ),
    ],
    [
      'cyclic occurrence',
      f.addFinding(b, { id: cycle, duplicateOf: cycle }, validAttempt),
    ],
    ['same-run retest', f.addFinding(sameRun, {}, f.addAttempt(sameRun))],
  ]);
  for (const id of [original, sameRunPrior])
    f.addIntent(f.addCase(f.run(), { retestOf: id }));
  const next = f.run();
  const ids = [...invalid.values()];
  const linked = ids.map((id) => f.addCase(next, { retestOf: id }).id);
  for (const scope of ['admission', 'decision']) {
    const holds = await readFindingWriteHolds(f.client, next, ids, scope);
    const caseHolds = await readCaseWriteHolds(f.client, next, linked, scope);
    for (const [i, [label, id]] of [...invalid].entries()) {
      assert.equal(holds.has(id), false, label);
      assert.equal(caseHolds.has(linked[i]), false, label);
    }
  }
});

test('verified recurrence traverses only exact relations, including a later dedup source case', async (t) => {
  const f = ledger(t);
  const run = f.run();
  const original = f.addFinding(f.addCase(run));
  const alias = f.addFinding(f.addCase(run), { duplicateOf: original });
  const unrelated = f.addFinding(f.addCase(run));
  const bRun = f.run();
  const wrong = f.addCase(bRun, { retestOf: unrelated }, { frozen: true });
  const matching = f.addCase(bRun, { retestOf: original }, { frozen: true });
  const g = f.addFinding(wrong, {
    caseIds: [wrong.id, matching.id],
    recurrenceOf: alias.toUpperCase(),
  });
  const h = f.addFinding(
    f.addCase(f.run(), { retestOf: g }, { frozen: true }),
    {
      recurrenceOf: g,
    },
  );
  const unrelatedPeer = f.addCase(f.run(), { retestOf: unrelated });
  const independent = f.addIntent(unrelatedPeer, {
    createdAt: '2026-01-02T00:00:00Z',
  });
  const hPeer = f.addCase(f.run(), { retestOf: h });
  const downstream = f.addIntent(hPeer);
  assert.deepEqual(
    await readFindingWriteHolds(f.client, run, [original, g, h], 'decision'),
    new Map([original, g, h].map((id) => [id, { unknown: downstream.action }])),
    'verified descendants are visible without expanding every retestOf of a dedup case',
  );
  const originalPeer = f.addCase(f.run(), { retestOf: alias });
  const source = f.addIntent(originalPeer, { outcome: 'pending' });
  const readOnly = f.run({ actionPolicy: 'non_submitting' });
  assert.equal(
    (await readFindingWriteHolds(f.client, readOnly, [g, h])).size,
    0,
  );
  assert.deepEqual(
    await readFindingWriteHolds(f.client, readOnly, [g, h], 'decision'),
    new Map(
      [g, h].map((id) => [
        id,
        { unknown: downstream.action, pending: source.action },
      ]),
    ),
  );
  const linked = f.addCase(readOnly, { retestOf: h });
  assert.deepEqual(
    await readCaseWriteHolds(f.client, readOnly, [linked.id], 'decision'),
    new Map([
      [linked.id, { unknown: downstream.action, pending: source.action }],
    ]),
  );
  assert.equal((await readCaseWriteHolds(f.client, readOnly)).size, 0);

  // A second, independently corroborated recurrence on a valid alias is
  // real evidence for the group, not an arbitrary one of G's retest cases.
  const corroboratedAlias = f.addFinding(wrong, {
    duplicateOf: g,
    recurrenceOf: unrelated,
  });
  const expected = { pending: source.action, unknown: independent.action };
  assert.deepEqual(
    await readFindingWriteHolds(f.client, run, [
      original,
      g,
      corroboratedAlias,
    ]),
    new Map([original, g, corroboratedAlias].map((id) => [id, expected])),
  );
});

test('plain historical links, corrupt ownership, and malformed or cyclic aliases do not establish recurrence ancestry', async (t) => {
  const f = ledger(t);
  const run = f.run();
  const original = f.addFinding(f.addCase(run));
  const another = f.addFinding(f.addCase(run));
  const visible = f.run();
  const ordinary = f.addCase(visible);
  const matching = f.addCase(visible, { retestOf: original });
  const wrongRun = f.addCase(f.run(), { retestOf: original });
  const foreignRun = f.run({}, randomUUID());
  const foreignCase = f.addCase(foreignRun, { retestOf: original });
  const foreignTarget = f.addFinding(f.addCase(foreignRun));
  f.addIntent(f.addCase(foreignRun, { retestOf: foreignTarget }));
  f.addIntent(f.addCase(f.run(), { retestOf: original }));
  const cycle = randomUUID();
  f.addFinding(f.addCase(run), { id: cycle, duplicateOf: cycle });
  f.addIntent(f.addCase(f.run(), { retestOf: cycle }));
  const crossRunAlias = f.addFinding(f.addCase(visible), {
    duplicateOf: original,
  });
  f.addIntent(f.addCase(f.run(), { retestOf: crossRunAlias }));
  const corruptOccurrence = randomUUID();
  const historical = f.addFinding(ordinary, { recurrenceOf: original });
  const ids = [
    historical,
    // Do not borrow a case reference from another member that doesn't
    // corroborate this recurrence record on the persisted Finding itself.
    f.addFinding(matching, { duplicateOf: historical }),
    f.addFinding(matching, { knownFindingId: original }),
    f.addFinding(f.addCase(visible, { retestOf: another }), {
      recurrenceOf: original,
    }),
    f.addFinding(f.addCase(visible, { retestOf: 'not-a-uuid' }), {
      recurrenceOf: original,
    }),
    f.addFinding(matching, { recurrenceOf: [original] }),
    f.addFinding(matching, { recurrenceOf: randomUUID() }),
    f.addFinding(ordinary, {
      recurrenceOf: original,
      caseIds: { [matching.id]: true },
    }),
    f.addFinding(ordinary, {
      recurrenceOf: original,
      caseIds: [wrongRun.id, foreignCase.id],
    }),
    f.addFinding({ ...ordinary, id: wrongRun.id }, { recurrenceOf: original }),
    f.addFinding(
      { ...ordinary, id: foreignCase.id },
      { recurrenceOf: original },
    ),
    f.addFinding(f.addCase(run, { retestOf: original }), {
      recurrenceOf: original,
    }),
    f.addFinding(f.addCase(visible, { retestOf: foreignTarget }), {
      recurrenceOf: foreignTarget,
    }),
    f.addFinding(f.addCase(visible, { retestOf: cycle }), {
      recurrenceOf: cycle,
    }),
    f.addFinding(f.addCase(f.run(), { retestOf: crossRunAlias }), {
      recurrenceOf: crossRunAlias,
    }),
    f.addFinding(matching, {
      id: corruptOccurrence,
      recurrenceOf: original,
      duplicateOf: corruptOccurrence,
    }),
  ];
  assert.deepEqual(
    await readFindingWriteHolds(f.client, visible, ids),
    new Map(),
  );
  assert.deepEqual(
    await readFindingWriteHolds(f.client, visible, ids, 'decision'),
    new Map(),
  );
  const linked = ids.map((id) => f.addCase(visible, { retestOf: id }).id);
  assert.equal(
    (await readCaseWriteHolds(f.client, visible, linked, 'admission')).size,
    0,
  );
});

test('an unfrozen document link stays backward-only; an exact legacy publication still verifies it', async (t) => {
  const f = ledger(t);
  const source = f.run();
  const original = f.addFinding(f.addCase(source));
  const bRun = f.run();
  const b = f.addCase(bRun, { retestOf: original, frozen: true });
  const g = f.addFinding(b, { recurrenceOf: original });
  const upstream = f.addIntent(f.addCase(f.run(), { retestOf: original }));
  const downstream = f.addIntent(f.addCase(f.run(), { retestOf: g }), {
    outcome: 'pending',
  });
  const own = { unknown: upstream.action };
  const both = { ...own, pending: downstream.action };
  assert.deepEqual(
    await readFindingWriteHolds(f.client, bRun, [original, g], 'decision'),
    new Map([
      [original, own],
      [g, both],
    ]),
  );

  f.putRetests(bRun, [
    {
      findingId: original,
      recurrenceFindingId: g,
      caseId: b.id,
      outcome: 'recurred',
    },
  ]);
  assert.deepEqual(
    await readFindingWriteHolds(f.client, bRun, [original, g], 'decision'),
    new Map([
      [original, both],
      [g, both],
    ]),
  );
  assert.equal((await readCaseWriteHolds(f.client, bRun)).size, 0);
});

test('corroborated cross-run cycles terminate without adding any unlinked cases to live holds', async (t) => {
  const f = ledger(t);
  const a = randomUUID();
  const b = randomUUID();
  const aRun = f.run();
  const bRun = f.run();
  f.addFinding(f.addCase(aRun, { retestOf: b }, { frozen: true }), {
    id: a,
    recurrenceOf: b,
  });
  f.addFinding(f.addCase(bRun, { retestOf: a }, { frozen: true }), {
    id: b,
    recurrenceOf: a,
  });
  const uncorroborated = f.addFinding(f.addCase(bRun), { recurrenceOf: a });
  f.addIntent(f.addCase(bRun));
  const separate = f.addIntent(
    f.addCase(f.run(), { retestOf: uncorroborated }),
  );
  assert.equal((await readFindingWriteHolds(f.client, aRun, [a, b])).size, 0);
  const exact = f.addIntent(f.addCase(f.run(), { retestOf: b }));
  assert.deepEqual(
    await readFindingWriteHolds(f.client, aRun, [a, b, uncorroborated]),
    new Map([
      [a, { unknown: exact.action }],
      [b, { unknown: exact.action }],
      [uncorroborated, { unknown: separate.action }],
    ]),
  );
  assert.equal(
    (await readFindingSourceWriteHolds(f.client, aRun, [a, b])).size,
    0,
  );
});

test('published recurrence keeps the frozen source despite a different triage link or later peer activity', async (t) => {
  const f = ledger(t);
  const h = f.addFinding(f.addCase(f.run()));
  const prior = f.run();
  const original = f.addFinding(f.addCase(prior), {
    triageDisposition: 'closed',
    knownFindingId: h,
  });
  const bRun = f.run();
  const b = f.addCase(bRun, { retestOf: original });
  const g = f.addFinding(b, { recurrenceOf: h });
  const direct = f.addFinding(b, { recurrenceOf: original });
  const next = f.run();
  const linked = f.addCase(next, { retestOf: g });
  const unrelated = f.addIntent(f.addCase(f.run(), { retestOf: h }), {
    createdAt: '2026-01-03T00:00:00Z',
  });
  const peer = f.addIntent(f.addCase(f.run(), { retestOf: original }), {
    outcome: 'pending',
  });
  assert.deepEqual(
    await readFindingWriteHolds(f.client, next, [g, direct]),
    new Map([[direct, { pending: peer.action }]]),
  );

  f.putRetests(bRun, [
    {
      findingId: original,
      recurrenceFindingId: g,
      caseId: b.id,
      outcome: 'recurred',
    },
  ]);
  for (const outcome of ['pending', 'unknown']) {
    f.settle(peer, outcome);
    const expected = { [outcome]: peer.action };
    for (const scope of ['admission', 'decision']) {
      assert.deepEqual(
        await readFindingWriteHolds(f.client, next, [h, original, g], scope),
        new Map([
          [h, { unknown: unrelated.action }],
          [original, expected],
          [g, expected],
        ]),
      );
      assert.deepEqual(
        await readCaseWriteHolds(f.client, next, [linked.id], scope),
        new Map([[linked.id, expected]]),
      );
    }
    assert.equal((await readCaseWriteHolds(f.client, bRun, [b.id])).size, 0);
    assert.equal(
      (await readCaseWriteHolds(f.client, next, [linked.id])).size,
      0,
    );
    assert.equal(
      (await readFindingSourceWriteHolds(f.client, next, [h, original, g]))
        .size,
      0,
    );
  }
  assert.deepEqual(
    await resolveFindingGroups(f.client, f.projectId, [h, original, g]),
    new Map(
      [h, original, g].map((id) => [id, { findingId: id, memberIds: [id] }]),
    ),
  );
  f.deleteSession(bRun);
  assert.deepEqual(
    await readFindingWriteHolds(f.client, next, [g, direct]),
    new Map([[direct, { unknown: peer.action }]]),
    'deleting session evidence removes only the fallback edge',
  );
});

test('published recurrence can cite valid same-run aliases and a dedup source case', async (t) => {
  const f = ledger(t);
  const prior = f.run();
  const original = f.addFinding(f.addCase(prior));
  const oldAlias = f.addFinding(f.addCase(prior), { duplicateOf: original });
  const bRun = f.run();
  const b = f.addCase(bRun, { retestOf: oldAlias.toUpperCase() });
  const origin = f.addCase(bRun);
  const g = f.addFinding(origin, { caseIds: [origin.id, b.id] });
  const alias = f.addFinding(f.addCase(bRun), { duplicateOf: g });
  const leaf = f.addFinding(f.addCase(bRun), {
    duplicateOf: alias.toUpperCase(),
  });
  const source = f.addIntent(f.addCase(f.run(), { retestOf: original }));
  f.putRetests(bRun, [
    {
      findingId: original.toUpperCase(),
      recurrenceFindingId: leaf.toUpperCase(),
      caseId: b.id.toUpperCase(),
      outcome: 'recurred',
    },
  ]);
  const descendant = f.addIntent(f.addCase(f.run(), { retestOf: leaf }), {
    outcome: 'pending',
  });
  const expected = { unknown: source.action, pending: descendant.action };
  for (const scope of ['admission', 'decision']) {
    assert.deepEqual(
      await readFindingWriteHolds(
        f.client,
        bRun,
        [original, oldAlias, g, alias, leaf],
        scope,
      ),
      new Map([original, oldAlias, g, alias, leaf].map((id) => [id, expected])),
    );
    assert.deepEqual(
      await readCaseWriteHolds(f.client, bRun, [b.id], scope),
      new Map([[b.id, expected]]),
    );
  }
  assert.equal((await readCaseWriteHolds(f.client, bRun, [b.id])).size, 0);
  assert.equal(
    (
      await readFindingSourceWriteHolds(f.client, bRun, [
        original,
        g,
        alias,
        leaf,
      ])
    ).size,
    0,
  );
});

test('a verified recurrence survives an inconclusive current row only for live scopes', async (t) => {
  const f = ledger(t);
  const h = f.addFinding(f.addCase(f.run()));
  const origin = f.addCase(f.run());
  const original = f.addFinding(origin, { knownFindingId: h });
  const bRun = f.run();
  const b = f.addCase(bRun, { retestOf: original });
  const g = f.addFinding(b, { recurrenceOf: h });
  // Same source case and triage link, but not the occurrence in the event.
  const sibling = f.addFinding(b, { recurrenceOf: h });
  const next = f.run();
  const linked = f.addCase(next, { retestOf: g });
  const recurred = {
    findingId: original,
    caseId: b.id,
    outcome: 'recurred',
    recurrenceFindingId: g,
  };
  const inconclusive = {
    ...recurred,
    outcome: 'inconclusive',
    recurrenceFindingId: null,
  };
  f.putRetests(bRun, [inconclusive]);
  f.addRetestEvent(bRun, 1, [recurred]);
  f.addRetestEvent(bRun, 2, [inconclusive]);
  const unknown = f.addIntent(origin);
  const expected = { unknown: unknown.action };
  for (const scope of ['admission', 'decision']) {
    assert.deepEqual(
      await readFindingWriteHolds(f.client, next, [g, sibling, h], scope),
      new Map([[g, expected]]),
    );
    assert.deepEqual(
      await readCaseWriteHolds(f.client, next, [linked.id], scope),
      new Map([[linked.id, expected]]),
    );
  }
  // B still has direct source evidence; G's historical projection does not
  // start attributing F's writes to G or to a case explicitly linked to G.
  assert.deepEqual(
    await readCaseWriteHolds(f.client, bRun, [b.id], 'report'),
    new Map([[b.id, expected]]),
  );
  assert.equal((await readCaseWriteHolds(f.client, next)).size, 0);
  assert.deepEqual(
    await readFindingSourceWriteHolds(f.client, next, [original, g]),
    new Map([[original, expected]]),
  );
  const descendant = f.addIntent(f.addCase(f.run(), { retestOf: g }), {
    outcome: 'pending',
  });
  const unverified = f.addIntent(f.addCase(f.run(), { retestOf: sibling }), {
    createdAt: '2026-01-02T00:00:00Z',
  });
  for (const scope of ['admission', 'decision']) {
    assert.deepEqual(
      await readFindingWriteHolds(
        f.client,
        next,
        [original, g, sibling, h],
        scope,
      ),
      new Map([
        [original, { ...expected, pending: descendant.action }],
        [g, { ...expected, pending: descendant.action }],
        [sibling, { unknown: unverified.action }],
      ]),
    );
  }
  f.settle(unknown, 'succeeded');
  assert.deepEqual(
    await readFindingWriteHolds(f.client, next, [original]),
    new Map([[original, { pending: descendant.action }]]),
  );
  assert.equal((await readCaseWriteHolds(f.client, bRun, [b.id])).size, 0);
  f.settle(descendant, 'succeeded');
  assert.equal((await readFindingWriteHolds(f.client, next, [g])).size, 0);
});

test('the fallback rejects unbound, malformed and non-recurred session and event evidence', async (t) => {
  const f = ledger(t);
  const original = f.addFinding(f.addCase(f.run()));
  const other = f.addFinding(f.addCase(f.run()));
  const bRun = f.run();
  const otherRun = f.run();
  const foreignRun = f.run({}, randomUUID());
  const b = f.addCase(bRun, { retestOf: original });
  const sameRunUnowned = f.addCase(bRun, { retestOf: original });
  const otherRunCase = f.addCase(otherRun, { retestOf: original });
  const foreignCase = f.addCase(foreignRun, { retestOf: original });
  const g = f.addFinding(b, {
    caseIds: [b.id, otherRunCase.id, foreignCase.id],
  });
  const sameRunSibling = f.addFinding(f.addCase(bRun));
  const crossRunAlias = f.addFinding(otherRunCase, { duplicateOf: g });
  const crossProjectAlias = f.addFinding(foreignCase, { duplicateOf: g });
  const danglingAlias = f.addFinding(f.addCase(bRun), {
    duplicateOf: randomUUID(),
  });
  const cycle = randomUUID();
  f.addFinding(b, { id: cycle, duplicateOf: cycle });
  const badSource = randomUUID();
  const sourceRun = f.run();
  f.addFinding(f.addCase(sourceRun), { id: badSource, duplicateOf: badSource });
  const badSourceCase = f.addCase(bRun, { retestOf: badSource });
  const badSourceOccurrence = f.addFinding(badSourceCase);
  const upstream = f.addIntent(f.addCase(f.run(), { retestOf: original }));
  f.addIntent(f.addCase(f.run(), { retestOf: badSource }));
  const downstream = f.addIntent(f.addCase(f.run(), { retestOf: g }), {
    outcome: 'pending',
  });
  const row = {
    findingId: original,
    recurrenceFindingId: g,
    caseId: b.id,
    outcome: 'recurred',
  };
  f.putRetests(otherRun, [row]);
  const wrongProject = { ...bRun, projectId: foreignRun.projectId };
  f.putRetests(wrongProject, [row]);
  f.addRetestEvent(otherRun, 1, [row]);
  f.addRetestEvent(wrongProject, 1, [row]);
  f.addRetestEvent(bRun, 2, [row], 'case.result');
  const ids = [g, cycle, badSourceOccurrence];
  const linked = ids.map((id) => f.addCase(bRun, { retestOf: id }).id);
  let seq = 2;
  for (const [label, evidence] of [
    ['missing', undefined],
    ['object instead of array', row],
    ['null instead of array', null],
    ['stringified row', [null, 7, 'not JSON', JSON.stringify(row)]],
    ['still pending', [{ ...row, outcome: 'pending' }]],
    ['fixed', [{ ...row, outcome: 'fixed' }]],
    ['inconclusive', [{ ...row, outcome: 'inconclusive' }]],
    ['unrelated prior finding', [{ ...row, findingId: other }]],
    ['malformed prior ID', [{ ...row, findingId: 'bad-id' }]],
    ['unowned case', [{ ...row, caseId: sameRunUnowned.id }]],
    ['foreign run case', [{ ...row, caseId: otherRunCase.id }]],
    ['foreign project case', [{ ...row, caseId: foreignCase.id }]],
    ['unrelated occurrence', [{ ...row, recurrenceFindingId: sameRunSibling }]],
    ['missing occurrence', [{ ...row, recurrenceFindingId: null }]],
    [
      'cross-run occurrence alias',
      [{ ...row, recurrenceFindingId: crossRunAlias }],
    ],
    [
      'cross-project occurrence alias',
      [{ ...row, recurrenceFindingId: crossProjectAlias }],
    ],
    [
      'dangling occurrence alias',
      [{ ...row, recurrenceFindingId: danglingAlias }],
    ],
    ['cyclic occurrence alias', [{ ...row, recurrenceFindingId: cycle }]],
    [
      'cyclic frozen source',
      [
        {
          ...row,
          findingId: badSource,
          caseId: badSourceCase.id,
          recurrenceFindingId: badSourceOccurrence,
        },
      ],
    ],
    [
      'split across rows',
      [
        { ...row, outcome: 'fixed' },
        { ...row, caseId: sameRunUnowned.id },
      ],
    ],
  ]) {
    f.putRetests(bRun, evidence);
    // Retain all the rejected payloads. Even together, they cannot supply
    // a verified row by stitching fields from separate events or lines.
    f.addRetestEvent(bRun, ++seq, evidence);
    assert.deepEqual(
      await readFindingWriteHolds(
        f.client,
        bRun,
        [...ids, original],
        'decision',
      ),
      new Map([
        [g, { pending: downstream.action }],
        [original, { unknown: upstream.action }],
      ]),
      label,
    );
    assert.deepEqual(
      await readCaseWriteHolds(f.client, bRun, linked, 'admission'),
      new Map([[linked[0], { pending: downstream.action }]]),
      label,
    );
  }
});

test('canonical duplicate groups are transitive and include root, alias origins, merged cases and retestOf peers', async (t) => {
  const f = ledger(t);
  const sourceRun = f.run();
  const a = f.addCase(sourceRun);
  const merged = f.addCase(sourceRun);
  const root = f.addFinding(a, { caseIds: [merged.id] });
  const alias = f.addFinding(f.addCase(sourceRun), {
    duplicateOf: root.toUpperCase(),
  });
  const leafCase = f.addCase(sourceRun);
  const leaf = f.addFinding(leafCase, { duplicateOf: alias });
  const siblingAlias = f.addFinding(f.addCase(sourceRun), {
    duplicateOf: root,
  });
  const members = [root, alias, leaf, siblingAlias].sort();

  const laterRun = f.run();
  const knownCase = f.addCase(laterRun);
  const recurrenceCase = f.addCase(laterRun);
  const known = f.addFinding(knownCase, { knownFindingId: root });
  const recurrence = f.addFinding(recurrenceCase, { recurrenceOf: root });
  f.addIntent(knownCase);
  f.addIntent(recurrenceCase);
  const groups = await resolveFindingGroups(f.client, f.projectId, [
    root,
    alias,
    leaf.toUpperCase(),
    siblingAlias,
    root.toUpperCase(),
    known,
    recurrence,
    randomUUID(),
  ]);
  assert.equal(groups.size, 6);
  for (const id of members)
    assert.deepEqual(groups.get(id), { findingId: root, memberIds: members });
  assert.deepEqual(groups.get(known), { findingId: known, memberIds: [known] });
  assert.deepEqual(groups.get(recurrence), {
    findingId: recurrence,
    memberIds: [recurrence],
  });
  assert.equal(
    (await readFindingWriteHolds(f.client, sourceRun, members)).size,
    0,
  );

  const retestRun = f.run();
  const linked = f.addCase(retestRun, { retestOf: leaf });
  const rootPending = f.addIntent(a, { outcome: 'pending' });
  const expectedRoot = { pending: rootPending.action };
  assert.deepEqual(
    await readFindingWriteHolds(f.client, sourceRun, [leaf.toUpperCase()]),
    new Map([[leaf, expectedRoot]]),
  );
  assert.deepEqual(
    await readCaseWriteHolds(f.client, retestRun),
    new Map([[linked.id, expectedRoot]]),
  );
  f.settle(rootPending, 'succeeded');

  // The retained document does not list leafCase; the alias's own case_id
  // still makes it part of the source group in both directions.
  const aliasUnknown = f.addIntent(leafCase);
  const mergedPending = f.addIntent(merged, {
    outcome: 'pending',
    kind: 'submit',
  });
  const expectedGroup = {
    unknown: aliasUnknown.action,
    pending: mergedPending.action,
  };
  assert.deepEqual(
    await readFindingSourceWriteHolds(f.client, sourceRun, members),
    new Map(members.map((id) => [id, expectedGroup])),
  );
  assert.deepEqual(
    await readCaseWriteHolds(f.client, retestRun, [linked.id], 'report'),
    new Map([[linked.id, expectedGroup]]),
  );
  f.settle(mergedPending, 'succeeded');

  const peer = f.addCase(f.run(), { retestOf: siblingAlias });
  const peerPending = f.addIntent(peer, { outcome: 'pending' });
  const expectedAdmission = {
    pending: peerPending.action,
    unknown: aliasUnknown.action,
  };
  assert.deepEqual(
    await readFindingWriteHolds(f.client, sourceRun, members),
    new Map(members.map((id) => [id, expectedAdmission])),
  );
  assert.deepEqual(
    await readCaseWriteHolds(f.client, retestRun, [linked.id], 'decision'),
    new Map([[linked.id, expectedAdmission]]),
  );
  assert.deepEqual(
    await readCaseWriteHolds(f.client, retestRun, [linked.id], 'report'),
    new Map([[linked.id, { unknown: aliasUnknown.action }]]),
  );
});

test('cycles, dangling links and cross-run/project aliases do not resolve to a canonical Finding', async (t) => {
  const f = ledger(t);
  const run = f.run();
  const rootCase = f.addCase(run);
  const root = f.addFinding(rootCase);
  const valid = f.addFinding(f.addCase(run), { duplicateOf: root });
  const self = randomUUID();
  f.addFinding(f.addCase(run), { id: self, duplicateOf: self });
  const cycleA = randomUUID();
  const cycleB = randomUUID();
  f.addFinding(f.addCase(run), { id: cycleA, duplicateOf: cycleB });
  f.addFinding(f.addCase(run), { id: cycleB, duplicateOf: cycleA });
  const dangling = f.addFinding(f.addCase(run), { duplicateOf: randomUUID() });
  const malformed = f.addFinding(f.addCase(run), { duplicateOf: 'invalid' });
  const crossRunCase = f.addCase(f.run());
  const crossRun = f.addFinding(crossRunCase, { duplicateOf: root });
  const foreignCase = f.addCase(f.run({}, randomUUID()));
  const foreign = f.addFinding(foreignCase, { duplicateOf: root });
  const crossProject = f.addFinding(f.addCase(run), { duplicateOf: foreign });
  const ids = [
    root,
    valid,
    self,
    cycleA,
    cycleB,
    dangling,
    malformed,
    crossRun,
    foreign,
    crossProject,
  ];
  const expected = { findingId: root, memberIds: [root, valid].sort() };
  assert.deepEqual(
    await resolveFindingGroups(f.client, f.projectId, ids),
    new Map([
      [root, expected],
      [valid, expected],
    ]),
  );
  const invalidHold = f.addIntent(crossRunCase);
  f.addIntent(foreignCase);
  // No traversal through the invalid edges. Keep a directly named corrupted
  // Finding's own ledger visible to hold checks; never silently lose it.
  assert.equal(
    (await readFindingWriteHolds(f.client, run, [root, valid])).size,
    0,
  );
  assert.deepEqual(
    await readFindingSourceWriteHolds(f.client, run, [crossRun]),
    new Map([[crossRun, { unknown: invalidHold.action }]]),
  );
  // Regression #12: only the retained origin has an unknown write, but the
  // old (valid) alias entry and a case linked to that alias must still hold.
  const rootUnknown = f.addIntent(rootCase);
  assert.deepEqual(
    await readFindingWriteHolds(f.client, run, [valid]),
    new Map([[valid, { unknown: rootUnknown.action }]]),
  );
  const retestRun = f.run();
  const linked = f.addCase(retestRun, { retestOf: valid });
  assert.deepEqual(
    await readCaseWriteHolds(f.client, retestRun),
    new Map([[linked.id, { unknown: rootUnknown.action }]]),
  );
});

test('dedicated requested-ID fallback is admission-only for unlinked technical Entry smoke', async (t) => {
  const f = ledger(t);
  const sourceRun = f.run();
  const source = f.addCase(sourceRun);
  const finding = f.addFinding(source);
  const clearFinding = f.addFinding(f.addCase(sourceRun));
  const run = f.run({ taskIntent: 'reproduce', retestFindingIds: [finding] });
  const smoke = f.addCase(run, { title: 'Entry smoke' });
  const clearRetest = f.addCase(run, { retestOf: clearFinding });
  const pending = f.addIntent(source, { outcome: 'pending' });
  const admitted = { pending: pending.action };
  assert.equal((await readCaseWriteHolds(f.client, run)).size, 0);
  for (const scope of ['report', 'decision'])
    assert.equal(
      (await readCaseWriteHolds(f.client, run, [smoke.id], scope)).size,
      0,
    );
  assert.deepEqual(
    await readCaseWriteHolds(f.client, run, undefined, 'admission'),
    new Map([[smoke.id, admitted]]),
  );
  assert.equal(
    (await readCaseWriteHolds(f.client, run, [clearRetest.id], 'admission'))
      .size,
    0,
  );
  assert.equal(
    (
      await readCaseWriteHolds(
        f.client,
        {
          ...run,
          effectiveConfig: { ...run.effectiveConfig, taskIntent: 'flow' },
        },
        [smoke.id],
        'admission',
      )
    ).size,
    0,
  );
  assert.equal(
    (
      await readCaseWriteHolds(
        f.client,
        {
          ...run,
          effectiveConfig: { ...run.effectiveConfig, retestFindingIds: [] },
        },
        [smoke.id],
        'admission',
      )
    ).size,
    0,
  );
  f.settle(pending, 'succeeded');
  // The fallback includes persisted retest peers too, even when the named
  // Finding's source is clear; that still is not technical smoke's evidence.
  const peer = f.addCase(f.run(), { retestOf: finding });
  const unknown = f.addIntent(peer);
  assert.deepEqual(
    await readCaseWriteHolds(f.client, run, [smoke.id], 'admission'),
    new Map([[smoke.id, { unknown: unknown.action }]]),
  );
  assert.equal((await readCaseWriteHolds(f.client, run)).size, 0);
  assert.equal(
    (await readCaseWriteHolds(f.client, run, [smoke.id], 'decision')).size,
    0,
  );
  const own = f.addIntent(smoke);
  assert.deepEqual(
    await readCaseWriteHolds(f.client, run),
    new Map([[smoke.id, { unknown: own.action }]]),
  );
});

test('read-only exact linked decisions and reports do not depend on permission to write', async (t) => {
  const f = ledger(t);
  const earlier = f.run();
  const source = f.addCase(earlier);
  const finding = f.addFinding(source);
  const retest = f.run({
    actionPolicy: 'non_submitting',
    taskIntent: 'reproduce',
    retestFindingIds: [finding],
  });
  const linked = f.addCase(retest, { retestOf: finding });
  const smoke = f.addCase(retest, { title: 'Entry smoke' });
  const otherRun = f.run();
  const peer = f.addCase(otherRun, { retestOf: finding });
  f.addIntent(peer, { outcome: 'pending' });
  assert.equal(
    (await readFindingWriteHolds(f.client, retest, [finding])).size,
    0,
    'read-only admission is permitted',
  );
  assert.equal(
    (await readCaseWriteHolds(f.client, retest, [linked.id], 'admission')).size,
    0,
  );
  assert.equal(
    (await readFindingWriteHolds(f.client, retest, [finding], 'decision')).get(
      finding,
    ).pending.sourceCaseId,
    peer.id,
  );
  assert.equal(
    (await readCaseWriteHolds(f.client, retest, [linked.id], 'decision')).get(
      linked.id,
    ).pending.sourceCaseId,
    peer.id,
  );
  assert.equal(
    (await readCaseWriteHolds(f.client, retest, [linked.id], 'report')).size,
    0,
    'not another retest’s history',
  );
  f.addIntent(source);
  const report = await readCaseWriteHolds(f.client, retest, [
    linked.id,
    smoke.id,
  ]);
  assert.equal(report.get(linked.id).unknown.sourceCaseId, source.id);
  assert.equal(report.has(smoke.id), false);
  assert.equal(
    (await readFindingSourceWriteHolds(f.client, retest, [finding])).get(
      finding,
    ).unknown.sourceCaseId,
    source.id,
  );
});

test('no ledger read for non-write-enabled admission or empty requested IDs', async () => {
  const client = {
    query() {
      assert.fail('Unexpected ledger query');
    },
  };
  const run = {
    id: randomUUID(),
    projectId: randomUUID(),
    effectiveConfig: { actionPolicy: 'non_submitting' },
  };
  const ids = [randomUUID()];
  assert.equal(
    (await readCaseWriteHolds(client, run, ids, 'admission')).size,
    0,
  );
  assert.equal(
    (await readCaseWriteHolds(client, run, undefined, 'admission')).size,
    0,
  );
  assert.equal((await readFindingWriteHolds(client, run, ids)).size, 0);
  run.effectiveConfig.actionPolicy = 'approved_workflows';
  assert.equal((await readCaseWriteHolds(client, run, [])).size, 0);
  assert.equal((await readFindingWriteHolds(client, run, [])).size, 0);
  assert.equal((await readFindingSourceWriteHolds(client, run, [])).size, 0);
  assert.equal((await resolveFindingGroups(client, run.projectId, [])).size, 0);
});
