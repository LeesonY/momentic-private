import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultActionPolicy } from '../dist/routes/runs.js';

const PROJECT = '11111111-1111-4111-8111-111111111111';
const ENV = '22222222-2222-4222-8222-222222222222';

function ctxWithRole(role) {
  const queries = [];
  return {
    queries,
    ctx: {
      actor: { userId: 'u1' },
      api: {
        db: {
          actor: (_actor, work) =>
            work({
              async query(sql, params) {
                queries.push({ sql, params });
                return { rows: role ? [{ role }] : [] };
              },
            }),
        },
      },
    },
  };
}

test('a run in a test environment defaults to business operations for owners and admins', async () => {
  for (const role of ['owner', 'admin']) {
    const { ctx, queries } = ctxWithRole(role);
    assert.equal(
      await defaultActionPolicy(ctx, {
        projectId: PROJECT,
        environmentId: ENV,
      }),
      'approved_workflows',
    );
    assert.equal(queries.length, 1);
    assert.deepEqual(queries[0].params, [PROJECT]);
  }
});

test('the default stays read-only without an environment, for plan-only sessions and without config rights', async () => {
  const none = ctxWithRole('owner');
  assert.equal(
    await defaultActionPolicy(none.ctx, { projectId: PROJECT }),
    'non_submitting',
  );
  const plan = ctxWithRole('owner');
  assert.equal(
    await defaultActionPolicy(plan.ctx, {
      projectId: PROJECT,
      environmentId: ENV,
      taskIntent: 'plan',
    }),
    'non_submitting',
  );
  assert.equal(none.queries.length + plan.queries.length, 0);
  for (const role of ['operator', 'viewer']) {
    const { ctx } = ctxWithRole(role);
    assert.equal(
      await defaultActionPolicy(ctx, {
        projectId: PROJECT,
        environmentId: ENV,
      }),
      'non_submitting',
    );
  }
});

test('a missing project is still an error, not a silent read-only default', async () => {
  const { ctx } = ctxWithRole(null);
  await assert.rejects(
    defaultActionPolicy(ctx, { projectId: PROJECT, environmentId: ENV }),
    (error) => error.code === 'NOT_FOUND',
  );
});
