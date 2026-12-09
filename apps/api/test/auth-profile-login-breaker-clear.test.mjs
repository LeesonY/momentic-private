import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StorageError } from '@localqa/storage';
import { ApiError } from '../dist/errors.js';
import { Router } from '../dist/router.js';
import { registerConfigRoutes } from '../dist/routes/config.js';

const path =
  '/api/v1/auth-profiles/00000000-0000-4000-8000-000000000001/login-breaker/clear';

function makeContext(globalRole, repoCalls = []) {
  let ended = false;
  const ctx = {
    req: { url: path },
    res: {
      statusCode: 200,
      end() {
        ended = true;
      },
    },
    api: {
      accountsRepo: {
        async authenticate(token) {
          assert.equal(token, 'valid-session');
          return { id: `user-${globalRole}`, globalRole };
        },
      },
      configRepo: {
        async clearAuthProfileLoginBreaker(actor, profileId) {
          repoCalls.push({ actor, profileId });
        },
      },
    },
    method: 'POST',
    pathname: path,
    query: {},
    headers: { cookie: 'session=valid-session' },
    params: {},
    body: undefined,
    rawBody: Buffer.alloc(0),
    actor: null,
    user: null,
    requestId: 'clear-breaker-test',
  };
  return { ctx, ended: () => ended };
}

function route() {
  const router = new Router();
  registerConfigRoutes(router);
  const match = router.match('POST', path);
  assert.ok(match, 'clear route must be registered');
  return match;
}

test('clear route requires a global admin and returns 204 without a body', async () => {
  const router = new Router();
  registerConfigRoutes(router);
  assert.equal(router.match('GET', path), null, 'endpoint is POST-only');
  const repoCalls = [];
  const { ctx, ended } = makeContext('admin', repoCalls);
  const match = route();
  ctx.params = match.params;
  await match.handler(ctx);
  assert.equal(ctx.res.statusCode, 204);
  assert.equal(ended(), true);
  assert.equal(ctx.body, undefined);
  assert.deepEqual(repoCalls, [
    {
      actor: { userId: 'user-admin' },
      profileId: '00000000-0000-4000-8000-000000000001',
    },
  ]);
});

test('project-level owners and operators cannot call the admin clear route', async () => {
  const repoCalls = [];
  const match = route();
  for (const role of ['member', 'operator']) {
    const { ctx } = makeContext(role, repoCalls);
    ctx.params = match.params;
    await assert.rejects(
      match.handler(ctx),
      (error) => error instanceof StorageError && error.code === 'FORBIDDEN',
    );
  }
  assert.deepEqual(repoCalls, []);
});

test('clear route rejects a malformed authProfileId before repository access', async () => {
  const repoCalls = [];
  const match = route();
  const { ctx } = makeContext('admin', repoCalls);
  ctx.params = { ...match.params, authProfileId: 'not-a-uuid' };
  await assert.rejects(
    match.handler(ctx),
    (error) => error instanceof ApiError && error.code === 'VALIDATION_ERROR',
  );
  assert.deepEqual(repoCalls, []);
});

test('clear route rejects callers without an authenticated session', async () => {
  const repoCalls = [];
  const match = route();
  const { ctx } = makeContext('admin', repoCalls);
  ctx.headers = {};
  ctx.params = match.params;
  await assert.rejects(
    match.handler(ctx),
    (error) =>
      error instanceof StorageError && error.code === 'UNAUTHENTICATED',
  );
  assert.deepEqual(repoCalls, []);
});
