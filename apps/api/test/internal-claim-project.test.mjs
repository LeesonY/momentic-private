import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Router } from '../dist/router.js';
import { registerInternalRoutes } from '../dist/routes/internal.js';
import { claimGateSql } from '@localqa/storage';

const router = new Router();
registerInternalRoutes(router);
const handler = router.match('POST', '/internal/v1/leases/claim').handler;

function requestContext() {
  return {
    api: {
      adminActor: { userId: 'admin' },
      db: { actor: (_actor, work) => work(client) },
      serviceIdentity: { verify: () => ({ serviceId: 'worker-pool' }) },
      coordinator: { claim: async () => null },
    },
    body: { workerId: 'worker-1', capabilities: ['chromium'] },
    headers: {},
    method: 'POST',
    pathname: '/internal/v1/leases/claim',
    req: { url: '/internal/v1/leases/claim' },
    query: {},
    rawBody: Buffer.from(
      JSON.stringify({ workerId: 'worker-1', capabilities: ['chromium'] }),
    ),
    requestId: 'unit-test',
    res: { statusCode: 0 },
  };
}

test('unscoped lease claim retries the next filtered project after an empty claim', async () => {
  const claimedProjects = [];
  let selectionSql = '';
  const ctx = requestContext();
  const client = {
    async query(sql) {
      selectionSql = sql;
      assert.ok(sql.includes(claimGateSql(true)));
      assert.match(sql, /LIMIT 10/);
      return {
        rows: [
          { project_id: 'first-project' },
          { project_id: 'second-project' },
        ],
      };
    },
  };
  ctx.api.db.actor = (_actor, work) => work(client);
  ctx.api.coordinator.claim = async (scope) => {
    claimedProjects.push(scope.projectId);
    if (scope.projectId === 'first-project') return null;
    return {
      task: {
        id: '11111111-1111-4111-8111-111111111111',
        runId: '22222222-2222-4222-8222-222222222222',
        role: 'executor',
        status: 'running',
        caseId: null,
        attempt: 1,
        summary: 'execute',
        elapsedSeconds: 0,
      },
      fencingToken: 2,
      leaseToken: 'lease-token',
      leaseUntil: '2026-12-05T00:00:45.000Z',
      contextVersion: 1,
    };
  };

  const lease = await handler(ctx);
  assert.equal(ctx.res.statusCode, 200);
  assert.equal(lease.task.id, '11111111-1111-4111-8111-111111111111');
  assert.deepEqual(claimedProjects, ['first-project', 'second-project']);
  assert.ok(selectionSql.includes('ORDER BY j.project_id'));
});

test('an explicit project claim remains scoped to the named project', async () => {
  const ctx = requestContext();
  ctx.headers['x-project-id'] = 'explicit-project';
  const claimedProjects = [];
  ctx.api.coordinator.claim = async (scope) => {
    claimedProjects.push(scope.projectId);
    return null;
  };
  ctx.api.db.actor = () => {
    assert.fail('explicit project must not scan candidate projects');
  };

  assert.equal(await handler(ctx), null);
  assert.equal(ctx.res.statusCode, 204);
  assert.deepEqual(claimedProjects, ['explicit-project']);
});
