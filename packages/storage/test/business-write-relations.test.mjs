// Execute the actual storage predicates in SQLite, adapting only PG array,
// cast and JSONB membership syntax. No PG, network or SQL-result stubs.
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
    CREATE TABLE run_cases(id TEXT PRIMARY KEY,project_id TEXT,run_id TEXT,document TEXT);
    CREATE TABLE findings(id TEXT PRIMARY KEY,project_id TEXT,run_id TEXT,case_id TEXT,document TEXT);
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
        .replaceAll('::uuid[]', '')
        .replaceAll('::text', '')
        .replace(
          "f.document->'caseIds' ? c.id",
          "EXISTS (SELECT 1 FROM json_each(f.document,'$.caseIds') WHERE value=c.id)",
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
  function addCase(r, document = {}) {
    const c = { id: randomUUID(), projectId: r.projectId, runId: r.id };
    db.prepare('INSERT INTO run_cases VALUES(?,?,?,?)').run(
      c.id,
      c.projectId,
      c.runId,
      JSON.stringify({ ...c, ...document }),
    );
    return c;
  }
  function addFinding(source, { id = randomUUID(), ...document } = {}) {
    db.prepare('INSERT INTO findings VALUES(?,?,?,?,?)').run(
      id,
      source.projectId,
      source.runId,
      source.id,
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
  return { client, projectId, run, addCase, addFinding, addIntent, settle };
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
