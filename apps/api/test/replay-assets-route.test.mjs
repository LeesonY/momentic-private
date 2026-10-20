// Real PostgreSQL + HTTP: a saved replay asset is served to project members
// only, from its content-addressed file, as an inert subresource.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AccountsRepository,
  Database,
  ProjectRepository,
  SecretVault,
  migrate,
} from '@localqa/storage';
import { createApiContext, createApiServer } from '../dist/index.js';
import { createTestServiceIdentity } from './support/internal-auth.mjs';

const docker = (...args) => {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (result.status !== 0)
    throw new Error(`Docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
};

const dir = join(tmpdir(), `localqa-replay-route-${randomUUID().slice(0, 8)}`);
const artifactsDir = join(dir, 'artifacts');
const svg = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);
const svgSha = createHash('sha256').update(svg).digest('hex');
const font = Buffer.from('woff2-icon-font-bytes');
const fontSha = createHash('sha256').update(font).digest('hex');
let container;
let db;
let vault;
let api;
let server;
let url;
let projectId;
let memberCookie;
let outsiderCookie;

const login = async (email, password) => {
  const response = await fetch(`${url}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(response.status, 200, `login ${email}`);
  return response.headers.get('set-cookie').split(';')[0];
};
const get = (sha256, cookie, project = projectId) =>
  fetch(`${url}/api/v1/projects/${project}/replay-assets/${sha256}`, {
    headers: cookie ? { cookie } : {},
  });

before(async () => {
  mkdirSync(dir, { recursive: true });
  const password = randomBytes(24).toString('hex');
  const env = join(dir, 'postgres.env');
  writeFileSync(
    env,
    `POSTGRES_USER=localqa\nPOSTGRES_DB=localqa\nPOSTGRES_PASSWORD=${password}\n`,
    { mode: 0o600 },
  );
  container = docker(
    'run',
    '--detach',
    '--publish',
    '127.0.0.1::5432',
    '--env-file',
    env,
    'postgres:18-alpine',
  );
  const port = docker('port', container, '5432/tcp').split(':').at(-1);
  const connection = `postgresql://localqa:${password}@127.0.0.1:${port}/localqa`;
  let migrated = false;
  for (let i = 0; i < 60 && !migrated; i++) {
    try {
      await migrate(
        connection,
        new URL('../../../packages/storage/migrations/', import.meta.url),
      );
      migrated = true;
    } catch {
      await delay(200);
    }
  }
  assert.ok(migrated, 'migrations apply');
  db = new Database(connection);
  vault = new SecretVault(1, new Map([[1, randomBytes(32)]]));
  const accounts = new AccountsRepository(db);
  const owner = await accounts.bootstrap({
    email: 'owner@replay-route.test',
    displayName: 'Owner',
    password: 'ReplayRouteOwner_123!',
  });
  const actor = { userId: owner.id };
  await accounts.create(actor, {
    email: 'outsider@replay-route.test',
    displayName: 'Outsider',
    password: 'ReplayRouteOutsider_123!',
  });
  projectId = (
    await new ProjectRepository(db).create(actor, { name: 'Replay route' })
  ).id;
  await db.actor(actor, (client) =>
    client.query(
      `INSERT INTO replay_assets(project_id,sha256,media_type,bytes)
       VALUES($1,$2,'image/svg+xml',$3),($1,$4,'font/woff2',$5)`,
      [projectId, svgSha, svg.length, fontSha, font.length],
    ),
  );
  mkdirSync(join(artifactsDir, projectId, 'replay-assets'), {
    recursive: true,
  });
  writeFileSync(join(artifactsDir, projectId, 'replay-assets', svgSha), svg);
  writeFileSync(
    join(artifactsDir, projectId, 'replay-assets', fontSha),
    Buffer.from('tampered-font-bytes!!'),
  );
  api = createApiContext({
    connectionString: connection,
    vault,
    artifactsDir,
    serviceActor: actor,
    serviceIdentity: createTestServiceIdentity().verifier,
    publicOrigin: 'http://localhost',
    modelTransport: async () => {
      throw new Error('no model calls');
    },
  });
  server = createApiServer(api);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  memberCookie = await login(
    'owner@replay-route.test',
    'ReplayRouteOwner_123!',
  );
  outsiderCookie = await login(
    'outsider@replay-route.test',
    'ReplayRouteOutsider_123!',
  );
});

after(async () => {
  server?.closeAllConnections?.();
  if (server) await new Promise((resolve) => server.close(() => resolve()));
  await api?.db.close().catch(() => {});
  vault?.dispose?.();
  await db?.close().catch(() => {});
  if (container) spawnSync('docker', ['rm', '--force', '--volumes', container]);
  rmSync(dir, { recursive: true, force: true });
});

test('a member gets the bytes as an inert, long-cached subresource', async () => {
  const response = await get(svgSha, memberCookie);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/svg+xml');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('content-security-policy'), /sandbox/);
  assert.match(
    response.headers.get('content-security-policy'),
    /default-src 'none'/,
  );
  assert.equal(
    response.headers.get('cross-origin-resource-policy'),
    'same-origin',
  );
  assert.match(response.headers.get('cache-control'), /immutable/);
  assert.equal(Buffer.from(await response.arrayBuffer()).equals(svg), true);
});

test('outsiders, anonymous callers, unknown and malformed hashes get nothing', async () => {
  assert.equal((await get(svgSha, outsiderCookie)).status, 404);
  assert.equal((await get(svgSha, null)).status, 401);
  assert.equal((await get('0'.repeat(64), memberCookie)).status, 404);
  assert.equal((await get('../../etc/passwd', memberCookie)).status, 404);
  assert.equal((await get(svgSha, memberCookie, randomUUID())).status, 404);
});

test('a file whose content no longer matches its hash is not served', async () => {
  const response = await get(fontSha, memberCookie);
  assert.equal(response.status, 404);
  assert.equal(
    Buffer.from(await response.arrayBuffer()).includes(Buffer.from('tampered')),
    false,
  );
});
