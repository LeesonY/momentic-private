import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Router } from '../dist/router.js';
import { registerInternalRoutes } from '../dist/routes/internal.js';
import { claimGateSql } from '@localqa/storage';

const router = new Router();
registerInternalRoutes(router);
const handler = router.match('POST', '/internal/v1/leases/claim').handler;

test('unscoped lease claim filters projects blocked by new run gates before choosing one', async () => {
  const claimedProjects = [];
  let selectionSql = '';
  const client = {
    async query(sql) {
      selectionSql = sql;
      // The project pick applies claimTask's own run gates, word for word.
      assert.ok(sql.includes(claimGateSql(true)));
      assert.match(sql, /interval '45 seconds'/);
      return {
        rows: [{ project_id: 'healthy-project' }],
      };
    },
  };
  const ctx = {
    api: {
      adminActor: { userId: 'admin' },
      db: { actor: (_actor, work) => work(client) },
      serviceIdentity: { verify: () => ({ serviceId: 'worker-pool' }) },
      coordinator: {
        claim: async (scope) => {
          claimedProjects.push(scope.projectId);
          return null;
        },
      },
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

  assert.equal(await handler(ctx), null);
  assert.equal(ctx.res.statusCode, 204);
  assert.deepEqual(claimedProjects, ['healthy-project']);
  assert.ok(selectionSql.includes('ORDER BY j.project_id'));
});
