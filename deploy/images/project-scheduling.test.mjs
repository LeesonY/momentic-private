import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Coordinator } from '../../packages/orchestrator/dist/index.js';
import {
  claimAdmissionSql,
  claimCandidateSql,
  claimGateSql,
  claimProbeAdmissionSql,
  claimProbeCandidateSql,
  claimTask,
} from '../../packages/storage/dist/index.js';
import {
  claimableProjectOffers,
  projectOffers,
  readClaimableProjectRows,
} from './project-scheduling.mjs';

const projects = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
];
const actor = { userId: '44444444-4444-4444-8444-444444444444' };
const capacity = 50;
const limits = {
  platformSlots: capacity,
  projectSlots: capacity,
  controlSlots: capacity,
};

function runProbe(db, options) {
  return readClaimableProjectRows(
    db,
    actor,
    claimProbeCandidateSql(),
    limits,
    options,
  );
}

test('round-robin offers share four slots and rotate the first project', () => {
  assert.deepEqual(projectOffers(['a', 'b'], 4, 0), ['a', 'b', 'a', 'b']);
  assert.deepEqual(projectOffers(['a', 'b'], 4, 1), ['b', 'a', 'b', 'a']);
  assert.deepEqual(projectOffers(['a', 'b', 'c'], 4, 1), ['b', 'c', 'a', 'b']);
  assert.deepEqual(projectOffers([], 4, 0), []);
  assert.deepEqual(projectOffers(['a'], 0, 0), []);
});

function fakeProbeDb(projectRows) {
  let statements = 0;
  let transactions = 0;
  let probeSql = '';
  let probeParams = [];
  return {
    stats: () => ({ statements, transactions, probeSql, probeParams }),
    db: {
      async actor(receivedActor, work) {
        assert.deepEqual(receivedActor, actor);
        transactions++;
        statements += 4; // BEGIN, timezone, role, and set_config.
        const client = {
          async query(sql, params) {
            probeSql = sql;
            probeParams = params;
            statements++;
            return { rows: projectRows, rowCount: projectRows.length };
          },
        };
        const result = await work(client);
        statements++; // COMMIT.
        return result;
      },
    },
  };
}

async function fakeClaimSql(offers) {
  let statements = 0;
  let transactions = 0;
  const rows = (items = []) => ({ rows: items, rowCount: items.length });
  const client = {
    async query(sql) {
      statements++;
      if (sql.includes('SELECT is_admin() AS allowed'))
        return rows([{ allowed: true }]);
      if (sql.includes('pg_try_advisory_xact_lock'))
        return rows([{ locked: true }]);
      if (sql.includes('SELECT count(*) FILTER'))
        return rows([{ children: 0, project: 0, control: 0 }]);
      if (sql.startsWith('SELECT j.*,r.context_version,r.status run_status'))
        return rows();
      throw new Error(`Unexpected fake claim SQL: ${sql}`);
    },
  };
  const coordinator = new Coordinator({
    db: {
      actor: async (_actor, work) => {
        transactions++;
        statements += 4; // BEGIN, timezone, role, and set_config.
        const result = await work(client);
        statements++; // COMMIT.
        return result;
      },
    },
    serviceActor: actor,
    vault: {},
  });
  await Promise.all(
    offers.map((projectId, index) =>
      coordinator.claim({ projectId, workerId: `fake-flight-${index}` }),
    ),
  );
  return { offers: offers.length, statements, transactions };
}

test('idle probe suppresses claim transactions and an eligible project keeps the claim path', async () => {
  const baseline = await fakeClaimSql(projectOffers(projects, capacity, 0));

  const idleProbe = fakeProbeDb(
    projects.map((id) => ({ id, has_claimable: false })),
  );
  const idleRows = await runProbe(idleProbe.db);
  const idleOffers = claimableProjectOffers(idleRows, capacity, 0);
  const idleClaims = await fakeClaimSql(idleOffers);

  const readyProbe = fakeProbeDb([
    { id: projects[0], has_claimable: true },
    { id: projects[1], has_claimable: false },
    { id: projects[2], has_claimable: false },
  ]);
  const readyRows = await runProbe(readyProbe.db);
  const readyOffers = claimableProjectOffers(readyRows, capacity, 1);
  const readyClaims = await fakeClaimSql(readyOffers);

  assert.deepEqual(baseline, {
    offers: 50,
    statements: 450,
    transactions: 50,
  });
  assert.deepEqual(idleOffers, []);
  assert.deepEqual(idleClaims, { offers: 0, statements: 0, transactions: 0 });
  const idleStats = idleProbe.stats();
  assert.equal(idleStats.statements, 6);
  assert.equal(idleStats.transactions, 1);
  assert.deepEqual(idleStats.probeParams, [capacity, capacity, capacity]);
  assert.match(idleStats.probeSql, /j\.available_at<=clock_timestamp\(\)/);
  assert.ok(idleStats.probeSql.includes("r.status IN ('queued','running')"));
  assert.ok(idleStats.probeSql.includes(claimGateSql(true)));
  assert.ok(idleStats.probeSql.includes(claimProbeAdmissionSql()));
  assert.match(idleStats.probeSql, /priority\.role='reproducer'/);
  assert.match(idleStats.probeSql, /budget_reservations/);
  assert.match(idleStats.probeSql, /sharingPolicy/);
  assert.equal(idleStats.probeSql.includes('p.deleted_at IS NULL'), true);
  assert.ok(
    idleStats.probeSql.includes(
      claimCandidateSql('p.id', true, claimProbeAdmissionSql()),
    ),
  );

  // One eligible project gets all claim flights as before: Coordinator.claim,
  // lease/fencing, slot admission, and task ordering remain authoritative.
  assert.deepEqual(readyOffers, Array(capacity).fill(projects[0]));
  assert.deepEqual(readyClaims, {
    offers: 50,
    statements: 450,
    transactions: 50,
  });
  const readyStats = readyProbe.stats();
  assert.equal(readyStats.statements, 6);
  assert.equal(readyStats.transactions, 1);
  assert.deepEqual(readyStats.probeParams, [capacity, capacity, capacity]);

  // The project/probe transaction existed before this change; the saving is
  // the 50 empty fenced claim transactions (9 statements each).
  assert.equal(idleStats.statements + baseline.statements, 456);
  assert.equal(idleStats.statements + idleClaims.statements, 6);
  assert.equal(
    (idleStats.statements + baseline.statements - idleStats.statements) /
      (idleStats.statements + baseline.statements),
    450 / 456,
  );
});

test('the probe and claimTask evaluate one shared candidate predicate', async () => {
  let claimSql = '';
  const client = {
    async query(sql) {
      claimSql = sql;
      return { rows: [], rowCount: 0 };
    },
  };
  const lease = await claimTask(
    client,
    { projectId: projects[0], workerId: 'fake' },
    45,
    { children: true, control: false },
    true,
  );
  assert.equal(lease, null);
  // Coordinator.claim's admission booleans and the probe's slot limits feed
  // the same capacity/exclusive SQL; everything else is literally shared.
  assert.ok(
    claimSql.includes(
      claimCandidateSql(
        '$1',
        true,
        claimAdmissionSql('$2::boolean', '$3::boolean'),
      ),
    ),
  );
  assert.equal(
    claimProbeCandidateSql(),
    claimCandidateSql('p.id', true, claimProbeAdmissionSql()),
  );
  assert.ok(claimSql.includes(claimGateSql(true)));
  assert.match(claimSql, /priority\.role='reproducer'/);
});

test('a failing probe offers every active project instead of stalling claims', async () => {
  const errors = [];
  let calls = 0;
  const db = {
    async actor(receivedActor, work) {
      assert.deepEqual(receivedActor, actor);
      calls++;
      return work({
        async query(sql) {
          if (sql.includes('has_claimable'))
            throw Object.assign(new Error('bad row'), {
              code: 'VALIDATION_ERROR',
            });
          assert.equal(
            sql,
            "SELECT id FROM projects WHERE status='active' ORDER BY id",
          );
          return { rows: projects.map((id) => ({ id })) };
        },
      });
    },
  };
  const rows = await runProbe(db, {
    onProbeError: (error) => errors.push(error.code),
  });
  assert.equal(calls, 2);
  assert.deepEqual(errors, ['VALIDATION_ERROR']);
  assert.deepEqual(
    rows,
    projects.map((id) => ({ id, has_claimable: true })),
  );
  assert.deepEqual(claimableProjectOffers(rows, 4, 0), [
    projects[0],
    projects[1],
    projects[2],
    projects[0],
  ]);
});

test('a saturated worker skips the probe scan but keeps the project list', async () => {
  const seen = [];
  const db = {
    async actor(_actor, work) {
      return work({
        async query(sql) {
          seen.push(sql);
          return { rows: projects.map((id) => ({ id })) };
        },
      });
    },
  };
  const rows = await runProbe(db, { probe: false });
  assert.deepEqual(seen, [
    "SELECT id FROM projects WHERE status='active' ORDER BY id",
  ]);
  assert.deepEqual(
    rows.map((row) => row.id),
    projects,
  );
  assert.deepEqual(claimableProjectOffers(rows, 4, 0), []);
});
