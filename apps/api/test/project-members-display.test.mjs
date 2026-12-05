import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import { Router } from '../dist/router.js';
import { registerProjectRoutes } from '../dist/routes/projects.js';

const projectId = '00000000-0000-4000-8000-000000000001';
const memberId = '00000000-0000-4000-8000-000000000002';
const router = new Router();
registerProjectRoutes(router);
const handler = router.match(
  'GET',
  `/api/v1/projects/${projectId}/members`,
).handler;

function context({ authenticated = true } = {}) {
  const queries = [];
  const memberRow = {
    userId: memberId,
    role: 'viewer',
    displayName: '项目成员甲',
    email: 'member@example.test',
  };
  const client = {
    async query(sql, values = []) {
      queries.push({ sql, values });
      if (sql.includes('SELECT 1 FROM projects'))
        return { rowCount: 1, rows: [{ '?column?': 1 }] };
      if (sql.includes('project_member_directory'))
        return { rowCount: 1, rows: [memberRow] };
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  const ctx = {
    api: {
      accountsRepo: {
        authenticate: async () => ({
          id: 'project-reader',
          globalRole: 'member',
        }),
      },
      db: { actor: (_actor, work) => work(client) },
      adminActor: { userId: 'admin' },
    },
    actor: null,
    user: null,
    method: 'GET',
    headers: authenticated ? { cookie: 'session=valid-session' } : {},
    params: { projectId },
    query: { limit: '20' },
    res: { statusCode: 0 },
  };
  return { ctx, queries };
}

test('project member endpoint returns display name and email for scoped member rows', async () => {
  const { ctx, queries } = context();
  const page = parseContract('MemberPage', await handler(ctx));
  assert.equal(ctx.res.statusCode, 200);
  assert.deepEqual(page.items, [
    {
      userId: memberId,
      role: 'viewer',
      displayName: '项目成员甲',
      email: 'member@example.test',
    },
  ]);
  const memberQuery = queries.find(({ sql }) =>
    sql.includes('project_member_directory'),
  );
  assert.ok(memberQuery);
  assert.deepEqual(memberQuery.values, [projectId]);
  assert.match(memberQuery.sql, /ORDER BY user_id/);
});

test('project directory function gates access and scopes returned identities to project_members', () => {
  const migration = readFileSync(
    new URL(
      '../../../packages/storage/migrations/045_project_member_directory.sql',
      import.meta.url,
    ),
    'utf8',
  );
  assert.match(migration, /SECURITY DEFINER/);
  assert.match(migration, /public\.can_project\(pid, 'viewer'\)/);
  assert.match(migration, /FROM public\.project_members pm/);
  assert.match(migration, /JOIN public\.users u ON u\.id = pm\.user_id/);
  assert.match(migration, /WHERE pm\.project_id = pid/);
  assert.match(
    migration,
    /REVOKE ALL ON FUNCTION project_member_directory\(uuid\) FROM PUBLIC/,
  );
});

test('unauthenticated callers cannot list member identities', async () => {
  const { ctx, queries } = context({ authenticated: false });
  await assert.rejects(handler(ctx), { code: 'UNAUTHENTICATED' });
  assert.deepEqual(queries, []);
});
