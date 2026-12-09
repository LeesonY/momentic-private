// Real RLS, audit, and breaker lifecycle checks for migration 058.
// Run only against the disposable PostgreSQL database provisioned by scripts/test-pg.mjs.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import {
  AccountsRepository,
  ConfigurationRepository,
  Database,
  ProjectRepository,
  SecretVault,
  StorageError,
  migrate,
} from '../dist/index.js';
import { authProfileLoginBreakerOpen } from '../../orchestrator/dist/index.js';

const pg = createRequire(new URL('../package.json', import.meta.url))('pg');
const connection =
  process.env.LOCALQA_TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!connection) throw new Error('LOCALQA_TEST_DATABASE_URL is required');

const ORIGIN = 'https://fixture.breaker-clear.test';
const randomPass = () => 'Aa1-' + randomBytes(12).toString('hex');
const asActor = (user) => ({ userId: user.id });

let root;
let db;
let configs;
let admin;
let owner;
let outsider;
let project;
let profile;

async function readWithActor(actor) {
  return db.actor(actor, (client) =>
    authProfileLoginBreakerOpen(
      client,
      project.id,
      profile.id,
      profile.version,
    ),
  );
}

async function readWithWorkerRole(workerProjectId = project.id) {
  return db.worker(
    { projectId: workerProjectId, workerId: 'breaker-clear-integration' },
    (client) =>
      authProfileLoginBreakerOpen(
        client,
        project.id,
        profile.id,
        profile.version,
      ),
  );
}

before(async () => {
  await migrate(connection);
  root = new pg.Pool({ connectionString: connection, max: 4 });
  db = new Database(connection);
  const vault = new SecretVault(1, new Map([[1, randomBytes(32)]]));
  const accounts = new AccountsRepository(db);
  const projects = new ProjectRepository(db);
  configs = new ConfigurationRepository(db, vault);

  const bootstrap = await accounts.bootstrap({
    email: 'admin@breaker-clear.test',
    displayName: 'Breaker Clear Admin',
    password: randomPass(),
  });
  admin = asActor(bootstrap);
  owner = await accounts.create(admin, {
    email: 'owner@breaker-clear.test',
    displayName: 'Breaker Clear Owner',
    password: randomPass(),
  });
  outsider = await accounts.create(admin, {
    email: 'outsider@breaker-clear.test',
    displayName: 'Breaker Clear Outsider',
    password: randomPass(),
  });
  project = await projects.create(admin, { name: 'Breaker Clear Project' });
  await projects.replaceMembers(admin, project.id, {
    expectedVersion: project.version,
    members: [{ userId: owner.id, role: 'owner' }],
  });
  const environment = await configs.createEnvironment(
    asActor(owner),
    project.id,
    {
      name: 'Breaker Clear Environment',
      baseUrl: ORIGIN + '/',
      allowedOrigins: [ORIGIN],
      excludedPaths: [],
      tlsPolicy: 'strict',
      defaultAuthProfileId: null,
    },
  );
  profile = await configs.createAuthProfile(asActor(owner), project.id, {
    environmentId: environment.id,
    name: 'Breaker Clear Profile',
    mode: 'agent',
    sharingPolicy: 'shared_state',
    allowedOrigins: [ORIGIN],
    agentConfig: {
      loginUrl: ORIGIN + '/login',
      instructions: 'Use the declared test credentials.',
      variables: [
        { name: 'USERNAME', sensitive: false },
        { name: 'PASSWORD', sensitive: true },
      ],
    },
    secretInput: { USERNAME: 'qa_user', PASSWORD: randomPass() },
  });
});

after(async () => {
  await root?.end();
  await db?.close();
});

test('058/060 clear, audit, scoped runtime reads, and trigger reopen', async () => {
  const firstSessionId = randomUUID();
  await root.query(
    `INSERT INTO auth_profile_login_breakers(
       project_id,auth_profile_id,auth_profile_version,reason_code,source_session_id
     ) VALUES($1,$2,$3,'invalid_credentials',$4)`,
    [project.id, profile.id, profile.version, firstSessionId],
  );

  assert.equal(await readWithActor(admin), true, 'admin sees the open status');
  assert.equal(
    await readWithActor(asActor(owner)),
    true,
    'project member can ask only for the status bit',
  );
  assert.equal(
    await readWithActor(asActor(outsider)),
    false,
    'an out-of-project actor cannot probe breaker state',
  );
  assert.equal(
    await readWithWorkerRole(),
    true,
    'scoped worker can ask only for the status bit',
  );
  assert.equal(
    await readWithWorkerRole(randomUUID()),
    false,
    'a worker scoped to another project cannot probe breaker state',
  );
  const hiddenDetails = await db.actor(asActor(owner), (client) =>
    client.query('SELECT * FROM auth_profile_login_breakers'),
  );
  assert.deepEqual(
    hiddenDetails.rows,
    [],
    'RLS still hides breaker rows and history',
  );

  const clearPrivileges = (
    await root.query(
      `SELECT has_column_privilege(
         'localqa_app','auth_profile_login_breakers','cleared_at','UPDATE'
       ) AS can_update,
       has_function_privilege(
         'localqa_app',
         'public.clear_auth_profile_login_breaker_admin(uuid)',
         'EXECUTE'
       ) AS can_call_clear`,
    )
  ).rows[0];
  assert.deepEqual(clearPrivileges, {
    can_update: false,
    can_call_clear: true,
  });
  await assert.rejects(
    db.actor(admin, (client) =>
      client.query(
        `UPDATE auth_profile_login_breakers SET cleared_at=clock_timestamp()
         WHERE project_id=$1 AND auth_profile_id=$2 AND auth_profile_version=$3`,
        [project.id, profile.id, profile.version],
      ),
    ),
    (error) => error instanceof StorageError,
    'localqa_app cannot bypass the audited clear function with a direct UPDATE',
  );
  await assert.rejects(
    db.actor(asActor(owner), (client) =>
      client.query(
        'SELECT * FROM public.clear_auth_profile_login_breaker_admin($1)',
        [profile.id],
      ),
    ),
    (error) => error instanceof StorageError,
    'the SECURITY DEFINER function independently rejects non-admin callers',
  );

  await assert.rejects(
    configs.clearAuthProfileLoginBreaker(asActor(owner), profile.id),
    (error) => error instanceof StorageError && error.code === 'FORBIDDEN',
  );
  assert.equal(
    await readWithActor(asActor(owner)),
    true,
    'denied clear leaves the breaker open',
  );

  // Call through Database.actor() as localqa_app. The SECURITY DEFINER
  // routine checks the actor, locks the profile and performs the RLS-safe update;
  // direct table UPDATE was explicitly denied above.
  await configs.clearAuthProfileLoginBreaker(admin, profile.id);
  const cleared = (
    await root.query(
      `SELECT project_id,auth_profile_id,auth_profile_version,source_session_id,
              opened_at,cleared_at
       FROM auth_profile_login_breakers
       WHERE project_id=$1 AND auth_profile_id=$2 AND auth_profile_version=$3`,
      [project.id, profile.id, profile.version],
    )
  ).rows[0];
  assert.ok(
    cleared?.cleared_at instanceof Date,
    'clear stores a timestamp, not a delete',
  );
  assert.equal(cleared.source_session_id, firstSessionId);
  assert.equal(await readWithActor(admin), false);
  assert.equal(await readWithActor(asActor(owner)), false);
  assert.equal(await readWithWorkerRole(), false);

  const audit = (
    await root.query(
      `SELECT project_id,actor_id,action,object_id,object_version,result
       FROM audit_log
       WHERE project_id=$1 AND actor_id=$2
         AND action='auth_profile.login_breaker_cleared' AND object_id=$3
       ORDER BY id DESC LIMIT 1`,
      [project.id, admin.userId, profile.id],
    )
  ).rows[0];
  assert.deepEqual(audit, {
    project_id: project.id,
    actor_id: admin.userId,
    action: 'auth_profile.login_breaker_cleared',
    object_id: profile.id,
    object_version: profile.version,
    result: 'ok',
  });

  // Exercise the existing INSERT ... ON CONFLICT DO NOTHING writer shape. The
  // BEFORE INSERT trigger must reopen the retained row before uniqueness is
  // checked, with no duplicate row or unique-violation error.
  const nextSessionId = randomUUID();
  await root.query(
    `INSERT INTO auth_profile_login_breakers(
       project_id,auth_profile_id,auth_profile_version,reason_code,source_session_id
     ) VALUES($1,$2,$3,'invalid_credentials',$4)
     ON CONFLICT (project_id,auth_profile_id,auth_profile_version) DO NOTHING`,
    [project.id, profile.id, profile.version, nextSessionId],
  );
  const reopened = (
    await root.query(
      `SELECT source_session_id,opened_at,cleared_at
       FROM auth_profile_login_breakers
       WHERE project_id=$1 AND auth_profile_id=$2 AND auth_profile_version=$3`,
      [project.id, profile.id, profile.version],
    )
  ).rows;
  assert.equal(reopened.length, 1, 'history row is reopened in place');
  assert.equal(reopened[0].source_session_id, nextSessionId);
  assert.equal(reopened[0].cleared_at, null);
  assert.equal(await readWithActor(admin), true);
  assert.equal(await readWithActor(asActor(owner)), true);
  assert.equal(await readWithWorkerRole(), true);
});
