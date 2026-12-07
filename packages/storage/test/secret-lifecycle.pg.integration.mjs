// P11 secret lifecycle against a disposable PostgreSQL 18 only.
// LOCALQA_TEST_DATABASE_URL must name a database called localqa_p11 and use a
// role that may run migrations. Repositories run as localqa_app under forced
// RLS; seeding and inspection use the root connection through node-pg
// (untyped parameters). Every credential value is generated at runtime and
// never printed; assertions only count rows or compare digests.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { parseContract } from '@localqa/contracts';
import {
  AccountsRepository,
  ConfigurationRepository,
  Database,
  ModelRepository,
  ProjectRepository,
  RunRepository,
  SecretRepository,
  SecretVault,
  StorageError,
  migrate,
} from '../dist/index.js';

const connection = process.env.LOCALQA_TEST_DATABASE_URL;
const uri = connection ? new URL(connection) : null;
if (!uri || uri.pathname !== '/localqa_p11')
  throw new Error('P11_REQUIRES_DISPOSABLE_PG_ONLY');

const MIGRATIONS = new URL('../migrations/', import.meta.url);
const LAST = '049_secret_lifecycle_cleanup.sql';
const ORIGIN = 'https://fixture.p11.test';
const CRITERION = {
  id: 'body',
  kind: 'element_visible',
  description: 'Body is visible',
  sourceKind: 'user_spec',
  sourceRef: 'p11-fixture',
  locator: { by: 'css', value: 'body' },
};
const example = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/report.sample.json', import.meta.url),
    'utf8',
  ),
).run;
const random = () => randomBytes(16).toString('hex');
const loginValue = () => 'Aa1-' + randomBytes(12).toString('hex');
const storageInput = () => ({
  storageState: JSON.stringify({ cookies: [], origins: [] }),
});

let scratch, root, db, vault, nextVault;
let accounts, projects, models, config, runs, secrets;
let admin, owner, operator, project, model;
const as = (user) => ({ userId: user.id });

const one = async (sql, params) => (await root.query(sql, params)).rows[0];
const count = async (sql, params) => (await one(sql, params)).n;
const versionsOf = (ids) =>
  count(
    'SELECT count(*)::int AS n FROM secret_versions WHERE secret_id = ANY($1::uuid[])',
    [ids],
  );
const headsOf = (ids) =>
  count('SELECT count(*)::int AS n FROM secrets WHERE id = ANY($1::uuid[])', [
    ids,
  ]);
const authSecret = async (authId, version) =>
  (
    await one(
      'SELECT secret_id FROM auth_profile_versions WHERE auth_profile_id=$1 AND version=$2',
      [authId, version],
    )
  )?.secret_id ?? null;
const authSecrets = async (authId) =>
  (
    await root.query(
      'SELECT DISTINCT secret_id FROM auth_profile_versions WHERE auth_profile_id=$1 AND secret_id IS NOT NULL',
      [authId],
    )
  ).rows.map((row) => row.secret_id);
const rawUrlSecret = async (runId) =>
  (await one('SELECT raw_url_secret_id FROM runs WHERE id=$1', [runId]))
    .raw_url_secret_id;
const storageCode = (code) => (error) =>
  error instanceof StorageError && error.code === code;

function newRun(extra = {}, config = {}, modelId = model.id) {
  return parseContract('Run', {
    ...example,
    id: randomUUID(),
    projectId: project.id,
    creatorId: operator.id,
    status: 'queued',
    phase: 'preflight',
    completion: 'none',
    terminationReason: null,
    version: 1,
    contextVersion: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    budgetUsed: {
      activeSeconds: 0,
      actions: 0,
      modelCalls: 0,
      reproductions: 0,
      totalTokens: 0,
    },
    effectiveConfig: {
      ...example.effectiveConfig,
      models: Object.fromEntries(
        Object.keys(example.effectiveConfig.models).map((role) => [
          role,
          { profileId: modelId, version: 1 },
        ]),
      ),
      environmentVersion: null,
      authProfileVersion: null,
      ...config,
    },
    ...extra,
  });
}
const createModel = (name) =>
  models.create(as(admin), {
    name,
    endpoint: 'https://model.p11.test/v1',
    configuredModelId: 'p11',
    adapter: 'openai_compatible',
    dataBoundary: 'internal',
    apiKey: random(),
  });
const createAuth = (name, projectId = project.id) =>
  config.createAuthProfile(as(owner), projectId, {
    name,
    mode: 'storage_state',
    storageCriterion: CRITERION,
    allowedOrigins: [ORIGIN],
    secretInput: storageInput(),
  });
const rotate = (auth) =>
  config.updateAuthProfile(as(owner), auth.projectId, auth.id, {
    expectedVersion: auth.version,
    secretInput: storageInput(),
  });
async function finish(run, status = 'completed') {
  const current = await one('SELECT version FROM runs WHERE id=$1', [run.id]);
  return runs.transition(
    as(operator),
    run.projectId,
    run.id,
    current.version,
    status,
  );
}
/** An app-role transaction held open by the test (an API request in flight). */
async function appTransaction(user) {
  const client = await root.connect();
  await client.query('BEGIN');
  await client.query('SET LOCAL ROLE localqa_app');
  await client.query("SELECT set_config('localqa.actor_id',$1,true)", [
    user.id,
  ]);
  return client;
}
const insertRunSql =
  "INSERT INTO runs(id,project_id,creator_id,display_url,status,phase,completion,context_version,version,effective_config,budget_used,auth_profile_id,auth_profile_version) VALUES($1,$2,$3,'https://fixture.p11.test/','queued','preflight','none',1,1,$4,$5,$6,$7)";
const insertRunParams = (run, authId, version) => [
  run.id,
  run.projectId,
  run.creatorId,
  { ...run.effectiveConfig, authProfileVersion: version },
  run.budgetUsed,
  authId,
  version,
];
/** Seed private run auth material in replica mode (unrelated keys skipped). */
async function seedAuthMaterial(projectId, runId, authId, authVersion) {
  const ids = {
    session: randomUUID(),
    state: randomUUID(),
    grant: randomUUID(),
    input: randomUUID(),
    task: randomUUID(),
  };
  const client = await root.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    await client.query(
      "INSERT INTO auth_execution_sessions(id,project_id,run_id,task_id,worker_id,fencing_token,context_version,context_id,auth_profile_id,auth_profile_version,auth_epoch,purpose,status,expires_at,import_auth_state_id) VALUES($1,$2,$3,$4,'p11-worker',1,1,$5,$6,$7,1,'importer','ended',clock_timestamp(),$8)",
      [
        ids.session,
        projectId,
        runId,
        ids.task,
        randomUUID(),
        authId,
        authVersion,
        ids.state,
      ],
    );
    await client.query(
      "INSERT INTO run_auth_states(id,project_id,run_id,auth_profile_id,auth_profile_version,context_version,capturing_context_id,capturing_session_id,capturing_task_id,capturing_worker_id,capturing_fencing_token,capturing_grant_id,auth_epoch,status,ciphertext,nonce,auth_tag,key_version,state_hmac,hmac_key_version,origin_fingerprint) VALUES($1,$2,$3,$4,$5,1,$6,$7,$8,'p11-worker',1,$9,1,'granted',$10,$11,$12,1,$13,1,'p11')",
      [
        ids.state,
        projectId,
        runId,
        authId,
        authVersion,
        randomUUID(),
        ids.session,
        ids.task,
        randomUUID(),
        randomBytes(16),
        randomBytes(12),
        randomBytes(16),
        randomBytes(32).toString('hex'),
      ],
    );
    await client.query(
      "INSERT INTO auth_import_grants(id,project_id,run_id,task_id,auth_session_id,auth_state_id,state_fingerprint,worker_id,fencing_token,context_version,context_id,auth_profile_id,auth_profile_version,auth_epoch,status,deadline) VALUES($1,$2,$3,$4,$5,$6,$7,'p11-worker',1,1,$8,$9,$10,1,'ended',clock_timestamp())",
      [
        ids.grant,
        projectId,
        runId,
        ids.task,
        ids.session,
        ids.state,
        randomBytes(32).toString('hex'),
        randomUUID(),
        authId,
        authVersion,
      ],
    );
    await client.query(
      "INSERT INTO auth_otp_challenges(input_id,project_id,run_id,task_id,auth_session_id,fencing_token,context_version,auth_epoch,status,expires_at,ciphertext,nonce,auth_tag,key_version) VALUES($1,$2,$3,$4,$5,1,1,1,'submitted',clock_timestamp(),$6,$7,$8,1)",
      [
        ids.input,
        projectId,
        runId,
        ids.task,
        ids.session,
        randomBytes(8),
        randomBytes(12),
        randomBytes(16),
      ],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return ids;
}
/** Digests of every table 049 could touch; no ciphertext leaves the database. */
async function snapshot() {
  const digest = (table, order, column = null) =>
    one(
      `SELECT count(*)::int AS n, md5(coalesce(string_agg(${column ?? `to_jsonb(t)::text`}, ',' ORDER BY ${order}), '')) AS h FROM ${table} t`,
    );
  return {
    platform_secrets: await digest(
      'platform_secrets',
      'id',
      'md5(ciphertext)||id::text',
    ),
    secret_versions: await digest(
      'secret_versions',
      'id',
      'md5(ciphertext)||id::text',
    ),
    secrets: await digest('secrets', 'id'),
    project_integrations: await digest(
      'project_integrations',
      'project_id,kind',
    ),
    model_profile_versions: await digest(
      'model_profile_versions',
      'profile_id,version',
    ),
    auth_profile_versions: await digest(
      'auth_profile_versions',
      'auth_profile_id,version',
    ),
    runs: await digest('runs', 'id'),
    run_auth_states: await digest('run_auth_states', 'id', 'id::text'),
    audit_log: await digest('audit_log', 'id', 'id::text'),
  };
}

let seededBefore;
before(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'localqa-p11-'));
  const keyOne = randomBytes(32).toString('base64');
  writeFileSync(
    join(scratch, 'kek.json'),
    JSON.stringify({ activeVersion: 1, keys: { 1: keyOne } }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(scratch, 'kek-next.json'),
    JSON.stringify({
      activeVersion: 2,
      keys: { 1: keyOne, 2: randomBytes(32).toString('base64') },
    }),
    { mode: 0o600 },
  );
  vault = await SecretVault.fromProtectedFile(join(scratch, 'kek.json'));
  nextVault = await SecretVault.fromProtectedFile(
    join(scratch, 'kek-next.json'),
  );
  // Release N-1 schema: every migration before 049.
  const previous = join(scratch, 'migrations');
  mkdirSync(previous);
  for (const name of readdirSync(MIGRATIONS))
    if (name.endsWith('.sql') && name < LAST)
      copyFileSync(new URL(name, MIGRATIONS), join(previous, name));
  root = new pg.Pool({ connectionString: connection, max: 8 });
  const applied = await migrate(connection, pathToFileURL(previous + '/'));
  assert.ok(applied.length >= 48 && !applied.includes(LAST));
  db = new Database(connection);
  accounts = new AccountsRepository(db);
  projects = new ProjectRepository(db);
  models = new ModelRepository(db, vault);
  config = new ConfigurationRepository(db, vault);
  runs = new RunRepository(db, vault);
  secrets = new SecretRepository(db, vault);
  admin = await accounts.bootstrap({
    email: 'admin@p11.test',
    displayName: 'P11 admin',
    password: loginValue(),
  });
  owner = await accounts.create(as(admin), {
    email: 'owner@p11.test',
    displayName: 'P11 owner',
    password: loginValue(),
  });
  operator = await accounts.create(as(admin), {
    email: 'operator@p11.test',
    displayName: 'P11 operator',
    password: loginValue(),
  });
  project = await projects.create(as(admin), { name: 'P11 secrets' });
  await projects.replaceMembers(as(admin), project.id, {
    expectedVersion: 1,
    members: [
      { userId: owner.id, role: 'owner' },
      { userId: operator.id, role: 'operator' },
    ],
  });
  model = await createModel('p11-keep');
  model = await models.update(as(admin), model.id, {
    expectedVersion: model.version,
    apiKey: random(),
  });
  await models.grant(as(admin), project.id, model.id);
  // Data a release N-1 database already holds, including rows nothing
  // references any more (an unreferenced project secret and model credential).
  const auth = await createAuth('p11-before-049');
  await runs.create(
    as(operator),
    newRun({ targetUrl: ORIGIN + '/before?p11=1' }, { authProfileVersion: 1 }),
    [],
    { authProfileId: auth.id },
  );
  await secrets.create(
    as(owner),
    project.id,
    'p11-unreferenced',
    'auth',
    random(),
  );
  await root.query(
    "INSERT INTO platform_secrets(id,name,purpose,ciphertext,nonce,auth_tag,key_version) VALUES($1,'p11-unreferenced','model',$2,$3,$4,1)",
    [randomUUID(), randomBytes(24), randomBytes(12), randomBytes(16)],
  );
  await root.query(
    "INSERT INTO project_integrations(project_id,kind,document,credential_id,password_ciphertext,password_nonce,password_tag,password_key_version) VALUES($1,'zentao',$2,$3,$4,$5,$6,1)",
    [
      project.id,
      { enabled: true },
      randomUUID(),
      randomBytes(16),
      randomBytes(12),
      randomBytes(16),
    ],
  );
  seededBefore = await snapshot();
});
after(async () => {
  vault?.dispose();
  nextVault?.dispose();
  await db?.close();
  await root?.end();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

test('049 applies to a populated release N-1 database without touching any row', async () => {
  // 049 and any later migration of this release (e.g. 050) apply in order.
  const pending = readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith('.sql') && name >= LAST)
    .sort();
  assert.equal(pending[0], LAST);
  assert.deepEqual(await migrate(connection, MIGRATIONS), pending);
  assert.deepEqual(await snapshot(), seededBefore);
  assert.deepEqual(await migrate(connection, MIGRATIONS), []);
  const recorded = await one(
    'SELECT sha256 FROM storage_migrations WHERE name=$1',
    [LAST],
  );
  assert.equal(
    recorded.sha256,
    createHash('sha256')
      .update(readFileSync(new URL(LAST, MIGRATIONS), 'utf8'))
      .digest('hex'),
  );
});

test('049 catalog: dropped/changed keys, insert guards, grants and definers', async () => {
  const keys = Object.fromEntries(
    (
      await root.query(
        'SELECT conname, confdeltype FROM pg_constraint WHERE conname = ANY($1::text[])',
        [
          [
            'model_profile_versions_credential_id_fkey',
            'auth_profile_versions_project_id_secret_id_secret_version_fkey',
            'runs_project_id_raw_url_secret_id_raw_url_secret_version_fkey',
            'secret_versions_project_id_secret_id_fkey',
            'auth_execution_sessions_import_auth_state_id_fkey',
            'auth_import_grants_auth_state_id_fkey',
          ],
        ],
      )
    ).rows.map((row) => [row.conname, row.confdeltype]),
  );
  assert.deepEqual(keys, {
    secret_versions_project_id_secret_id_fkey: 'a',
    auth_execution_sessions_import_auth_state_id_fkey: 'n',
    auth_import_grants_auth_state_id_fkey: 'c',
  });
  const triggers = (
    await root.query(
      'SELECT tgrelid::regclass::text AS rel, tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname = ANY($1::text[]) ORDER BY 1,2',
      [
        [
          'model_version_credential_exists',
          'auth_version_secret_exists',
          'run_raw_url_secret_exists',
          'live_run_config',
          'live_run_auth_binding',
        ],
      ],
    )
  ).rows.map((row) => row.rel + '.' + row.tgname);
  assert.deepEqual(triggers, [
    'auth_profile_versions.auth_version_secret_exists',
    'model_profile_versions.model_version_credential_exists',
    'runs.live_run_auth_binding',
    'runs.live_run_config',
    'runs.run_raw_url_secret_exists',
  ]);
  const immutable = await one(
    "SELECT tgtype FROM pg_trigger WHERE tgrelid='secret_versions'::regclass AND tgname='immutable'",
  );
  assert.equal(immutable.tgtype & 8, 0, 'DELETE no longer rejected');
  assert.notEqual(immutable.tgtype & 16, 0, 'UPDATE still rejected');
  const grants = await one(
    "SELECT has_table_privilege('localqa_app','platform_secrets','DELETE') AS ps, has_table_privilege('localqa_app','project_integrations','DELETE') AS pi, has_table_privilege('localqa_worker','secret_versions','DELETE') AS wsv, has_function_privilege('localqa_worker','purge_terminal_auth_material(uuid,uuid,uuid)','EXECUTE') AS wpurge",
  );
  assert.deepEqual(grants, { ps: true, pi: false, wsv: false, wpurge: false });
  const definers = (
    await root.query(
      'SELECT p.proname, r.rolsuper AND p.prosecdef AS ok FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner WHERE p.proname = ANY($1::text[])',
      [
        [
          'purge_terminal_auth_material',
          'delete_project',
          'guard_project_secret_reference',
          'guard_model_version_credential',
          'require_live_config_reference',
        ],
      ],
    )
  ).rows;
  assert.equal(definers.length, 5);
  assert.ok(definers.every((row) => row.ok));
});

test('model deletion destroys every version credential and keeps siblings', async () => {
  let doomed = await createModel('p11-doomed');
  for (let i = 0; i < 2; i += 1)
    doomed = await models.update(as(admin), doomed.id, {
      expectedVersion: doomed.version,
      apiKey: random(),
    });
  await models.grant(as(admin), project.id, doomed.id);
  const credentials = (
    await root.query(
      'SELECT DISTINCT credential_id FROM model_profile_versions WHERE profile_id=$1 AND credential_id IS NOT NULL',
      [doomed.id],
    )
  ).rows.map((row) => row.credential_id);
  assert.equal(credentials.length, 3);
  const run = newRun({}, {}, doomed.id);
  await runs.create(as(operator), run);
  const confirm = { expectedVersion: doomed.version, confirmName: doomed.name };
  await assert.rejects(
    models.delete(as(admin), doomed.id, confirm),
    storageCode('MODEL_NOT_CONFIGURED'),
  );
  await finish(run);
  await models.delete(as(admin), doomed.id, confirm);
  assert.equal(
    await count(
      'SELECT count(*)::int AS n FROM platform_secrets WHERE id = ANY($1::uuid[])',
      [credentials],
    ),
    0,
  );
  const tombstone = await one(
    'SELECT credential_id FROM model_profile_versions WHERE profile_id=$1 ORDER BY version DESC LIMIT 1',
    [doomed.id],
  );
  assert.equal(tombstone.credential_id, null);
  assert.equal(
    (await models.readVersion(as(admin), doomed.id, 1)).apiKey,
    null,
  );
  assert.equal(
    await count(
      'SELECT count(*)::int AS n FROM model_profile_versions v JOIN platform_secrets s ON s.id=v.credential_id WHERE v.profile_id=$1',
      [model.id],
    ),
    2,
  );
});

test('auth rotation destroys superseded secrets unless an active run still uses the profile', async () => {
  let auth = await createAuth('p11-rotate');
  const first = await authSecret(auth.id, 1);
  auth = await rotate(auth);
  const second = await authSecret(auth.id, 2);
  assert.equal(await versionsOf([first]), 0);
  assert.equal(await headsOf([first]), 0);
  assert.equal(await versionsOf([second]), 1);
  const run = newRun({}, { authProfileVersion: auth.version });
  await runs.create(as(operator), run, [], { authProfileId: auth.id });
  auth = await rotate(auth);
  assert.equal(await versionsOf([second]), 1, 'frozen version kept');
  await finish(run);
  auth = await rotate(auth);
  assert.equal(await versionsOf([second]), 0, 'swept at the next rotation');
  assert.equal((await authSecrets(auth.id)).length, 4);
  assert.equal(await versionsOf(await authSecrets(auth.id)), 1);
});

test('run admission and rotation serialize: stale admission fails, an admitted run keeps its secret', async () => {
  let auth = await createAuth('p11-race');
  // 1. Admission read the head, a rotation committed, then the run arrives.
  const stale = await appTransaction(operator);
  try {
    const head = (
      await stale.query('SELECT version FROM auth_profiles WHERE id=$1', [
        auth.id,
      ])
    ).rows[0].version;
    const frozenSecret = await authSecret(auth.id, head);
    auth = await rotate(auth);
    assert.equal(await versionsOf([frozenSecret]), 0);
    await assert.rejects(
      stale.query(insertRunSql, insertRunParams(newRun(), auth.id, head)),
      (error) =>
        error.code === 'P0001' && error.message === 'AUTH_PROFILE_CHANGED',
    );
  } finally {
    await stale.query('ROLLBACK');
    stale.release();
  }
  // The repository maps it to the existing stale-version error.
  await assert.rejects(
    runs.create(
      as(operator),
      newRun({}, { authProfileVersion: auth.version - 1 }),
      [],
      { authProfileId: auth.id },
    ),
    storageCode('VERSION_CONFLICT'),
  );
  // 2. The run is admitted first: rotation waits, then keeps its version.
  const admitted = await appTransaction(operator);
  const run = newRun();
  const held = await authSecret(auth.id, auth.version);
  let rotated = null;
  let pending;
  try {
    await admitted.query(
      insertRunSql,
      insertRunParams(run, auth.id, auth.version),
    );
    pending = rotate(auth).then((value) => (rotated = value));
    await sleep(1500);
    assert.equal(rotated, null, 'rotation waits for the admission');
    await admitted.query('COMMIT');
  } catch (error) {
    await admitted.query('ROLLBACK');
    throw error;
  } finally {
    admitted.release();
  }
  auth = await pending;
  assert.equal(await versionsOf([held]), 1, 'referenced version kept');
  const frozen = await one(
    'SELECT v.secret_id FROM runs r JOIN auth_profile_versions v ON v.project_id=r.project_id AND v.auth_profile_id=r.auth_profile_id AND v.version=r.auth_profile_version WHERE r.id=$1',
    [run.id],
  );
  assert.equal(frozen.secret_id, held);
  await finish({ ...run, projectId: project.id }, 'cancelled');
  // 3. Binding a waiting run later is checked the same way.
  const waiting = newRun();
  await runs.create(as(operator), waiting);
  const bind = (version) =>
    db.actor(as(operator), (client) =>
      client.query(
        'UPDATE runs SET auth_profile_id=$2,auth_profile_version=$3,version=version+1 WHERE id=$1',
        [waiting.id, auth.id, version],
      ),
    );
  await assert.rejects(bind(auth.version - 1), storageCode('VERSION_CONFLICT'));
  await bind(auth.version);
  await finish(waiting, 'cancelled');
});

test('revocation destroys every version and reports hasSecret=false', async () => {
  let auth = await createAuth('p11-revoke');
  auth = await rotate(auth);
  const ids = await authSecrets(auth.id);
  assert.equal(auth.hasSecret, true);
  const revoked = await config.updateAuthProfile(
    as(owner),
    project.id,
    auth.id,
    { expectedVersion: auth.version, revoke: true },
  );
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.hasSecret, false);
  assert.equal(await versionsOf(ids), 0);
  assert.equal(await headsOf(ids), 0);
  const stored = await one(
    "SELECT v.document->'hasSecret' AS has, v.secret_id FROM auth_profiles p JOIN auth_profile_versions v ON v.project_id=p.project_id AND v.auth_profile_id=p.id AND v.version=p.version WHERE p.id=$1",
    [auth.id],
  );
  assert.deepEqual(stored, { has: false, secret_id: null });
});

test('auth profile deletion waits for active runs, then destroys every version', async () => {
  let auth = await createAuth('p11-delete');
  auth = await rotate(auth);
  const run = newRun({}, { authProfileVersion: auth.version });
  await runs.create(as(operator), run, [], { authProfileId: auth.id });
  const confirm = { expectedVersion: auth.version, confirmName: auth.name };
  await assert.rejects(
    config.delete(as(owner), 'AuthProfile', project.id, auth.id, confirm),
    storageCode('CONFIG_IN_USE'),
  );
  await finish(run);
  const ids = await authSecrets(auth.id);
  await config.delete(as(owner), 'AuthProfile', project.id, auth.id, confirm);
  assert.equal(await versionsOf(ids), 0);
  assert.equal(await headsOf(ids), 0);
  const tombstone = await one(
    "SELECT secret_id, document->'hasSecret' AS has FROM auth_profile_versions WHERE auth_profile_id=$1 ORDER BY version DESC LIMIT 1",
    [auth.id],
  );
  assert.deepEqual(tombstone, { secret_id: null, has: false });
});

test('run deletion (owner only) destroys the raw URL secret', async () => {
  const run = newRun({ targetUrl: ORIGIN + '/run?p11=1' });
  await runs.create(as(operator), run);
  const secret = await rawUrlSecret(run.id);
  assert.ok(secret);
  const done = await finish(run);
  const confirm = { expectedVersion: done.version, confirmRunId: run.id };
  await assert.rejects(
    runs.delete(as(operator), run.id, confirm),
    storageCode('FORBIDDEN'),
  );
  await runs.delete(as(owner), run.id, confirm);
  assert.equal(await versionsOf([secret]), 0);
  assert.equal(await headsOf([secret]), 0);
});

test('environment deletion destroys raw URLs of its finished runs only', async () => {
  const environment = await config.createEnvironment(as(owner), project.id, {
    name: 'p11-env',
    baseUrl: ORIGIN + '/',
    allowedOrigins: [ORIGIN],
    tlsPolicy: 'strict',
  });
  const run = newRun(
    { targetUrl: ORIGIN + '/env?p11=1' },
    { environmentVersion: environment.version },
  );
  await runs.create(as(operator), run, [], { environmentId: environment.id });
  const other = newRun({ targetUrl: ORIGIN + '/other?p11=1' });
  await runs.create(as(operator), other);
  await finish(run);
  await config.delete(as(owner), 'Environment', project.id, environment.id, {
    expectedVersion: environment.version,
    confirmName: environment.name,
  });
  assert.equal(await versionsOf([await rawUrlSecret(run.id)]), 0);
  assert.equal(await versionsOf([await rawUrlSecret(other.id)]), 1);
  await finish(other, 'cancelled');
});

test('finished-run auth material is purged with its keys; active runs keep theirs', async () => {
  const auth = await createAuth('p11-material');
  const finished = newRun({}, { authProfileVersion: 1 });
  await runs.create(as(operator), finished, [], { authProfileId: auth.id });
  const active = newRun({}, { authProfileVersion: 1 });
  await runs.create(as(operator), active, [], { authProfileId: auth.id });
  const gone = await seedAuthMaterial(project.id, finished.id, auth.id, 1);
  const kept = await seedAuthMaterial(project.id, active.id, auth.id, 1);
  const done = await finish(finished, 'failed');
  await runs.delete(as(owner), finished.id, {
    expectedVersion: done.version,
    confirmRunId: finished.id,
  });
  assert.equal(
    await count('SELECT count(*)::int AS n FROM run_auth_states WHERE id=$1', [
      gone.state,
    ]),
    0,
  );
  assert.equal(
    await count(
      'SELECT count(*)::int AS n FROM auth_import_grants WHERE id=$1',
      [gone.grant],
    ),
    0,
  );
  assert.equal(
    (
      await one(
        'SELECT import_auth_state_id FROM auth_execution_sessions WHERE id=$1',
        [gone.session],
      )
    ).import_auth_state_id,
    null,
  );
  assert.deepEqual(
    await one(
      'SELECT status, ciphertext IS NULL AS cleared FROM auth_otp_challenges WHERE input_id=$1',
      [gone.input],
    ),
    { status: 'expired', cleared: true },
  );
  await config.updateAuthProfile(as(owner), project.id, auth.id, {
    expectedVersion: auth.version,
    revoke: true,
  });
  assert.equal(
    await count('SELECT count(*)::int AS n FROM run_auth_states WHERE id=$1', [
      kept.state,
    ]),
    1,
  );
  assert.equal(
    (
      await one('SELECT status FROM auth_otp_challenges WHERE input_id=$1', [
        kept.input,
      ])
    ).status,
    'submitted',
  );
  assert.equal(
    await versionsOf(await authSecrets(auth.id)),
    1,
    'active run keeps the secret',
  );
  await finish(active, 'cancelled');
});

test('RLS and privileges bound who can destroy what', async () => {
  assert.equal(
    await db.actor(
      as(operator),
      async (client) =>
        (
          await client.query(
            'DELETE FROM secret_versions WHERE project_id=$1',
            [project.id],
          )
        ).rowCount,
    ),
    0,
  );
  await assert.rejects(
    db.actor(as(operator), (client) =>
      client.query(
        'SELECT public.purge_terminal_auth_material($1::uuid,$2::uuid,NULL)',
        [project.id, randomUUID()],
      ),
    ),
    storageCode('NOT_FOUND'),
  );
  assert.equal(
    await db.actor(
      as(owner),
      async (client) =>
        (await client.query('DELETE FROM platform_secrets')).rowCount,
    ),
    0,
  );
  await assert.rejects(
    db.actor(as(owner), (client) =>
      client.query('DELETE FROM project_integrations WHERE project_id=$1', [
        project.id,
      ]),
    ),
    storageCode('NOT_FOUND'),
  );
  await assert.rejects(
    root.query(
      'UPDATE secret_versions SET key_version=key_version WHERE project_id=$1',
      [project.id],
    ),
    (error) => error.code === '23514',
  );
});

test('generic secret deletion removes all versions and refuses a referenced one', async () => {
  const secret = await secrets.create(
    as(owner),
    project.id,
    'p11-generic',
    'auth',
    random(),
  );
  const rotated = await secrets.rotate(
    as(owner),
    project.id,
    secret.id,
    1,
    nextVault,
  );
  assert.equal(rotated.version, 2);
  await secrets.delete(as(owner), project.id, secret.id, rotated.version);
  assert.equal(await versionsOf([secret.id]), 0);
  assert.equal(await headsOf([secret.id]), 0);
  const auth = await createAuth('p11-in-use');
  const used = await authSecret(auth.id, 1);
  await assert.rejects(
    secrets.delete(as(owner), project.id, used, 1),
    storageCode('CONFIG_IN_USE'),
  );
  assert.equal(await versionsOf([used]), 1);
});

test('deletion waits for a worker that is reading the secret', async () => {
  const auth = await createAuth('p11-reader');
  const secret = await authSecret(auth.id, 1);
  const reader = await root.connect();
  let deleted = false;
  let deletion;
  try {
    await reader.query('BEGIN');
    await reader.query(
      'SELECT 1 FROM secret_versions v JOIN secrets s ON s.id=v.secret_id AND s.project_id=v.project_id WHERE v.secret_id=$1 FOR SHARE OF s,v',
      [secret],
    );
    deletion = config
      .delete(as(owner), 'AuthProfile', project.id, auth.id, {
        expectedVersion: auth.version,
        confirmName: auth.name,
      })
      .then(() => (deleted = true));
    await sleep(1500);
    assert.equal(deleted, false);
    await reader.query('COMMIT');
  } finally {
    reader.release();
  }
  await deletion;
  assert.equal(await versionsOf([secret]), 0);
});

test('non-empty project deletion wipes its secrets and leaves other projects alone', async () => {
  const doomed = await projects.create(as(admin), { name: 'P11 doomed' });
  await projects.replaceMembers(as(admin), doomed.id, {
    expectedVersion: 1,
    members: [
      { userId: owner.id, role: 'owner' },
      { userId: operator.id, role: 'operator' },
    ],
  });
  await models.grant(as(admin), doomed.id, model.id);
  const auth = await createAuth('p11-doomed-auth', doomed.id);
  const run = newRun(
    { projectId: doomed.id, targetUrl: ORIGIN + '/doomed?p11=1' },
    { authProfileVersion: 1 },
  );
  await runs.create(as(operator), run, [], { authProfileId: auth.id });
  await root.query(
    "INSERT INTO project_integrations(project_id,kind,document,credential_id,password_ciphertext,password_nonce,password_tag,password_key_version) VALUES($1,'im_webhook',$2,$3,$4,$5,$6,1)",
    [
      doomed.id,
      { enabled: true },
      randomUUID(),
      randomBytes(16),
      randomBytes(12),
      randomBytes(16),
    ],
  );
  const confirm = async () => {
    const row = await one('SELECT version,name FROM projects WHERE id=$1', [
      doomed.id,
    ]);
    return { expectedVersion: row.version, confirmName: row.name };
  };
  await assert.rejects(
    projects.delete(as(admin), doomed.id, await confirm()),
    storageCode('CONFIG_IN_USE'),
  );
  await finish(run);
  await seedAuthMaterial(doomed.id, run.id, auth.id, 1);
  const others = () =>
    one(
      'SELECT (SELECT count(*) FROM secret_versions WHERE project_id=$1)::int AS sv, (SELECT count(*) FROM run_auth_states WHERE project_id=$1)::int AS st, (SELECT count(*) FROM project_integrations WHERE project_id=$1 AND password_ciphertext IS NOT NULL)::int AS pi',
      [project.id],
    );
  const before = await others();
  await projects.delete(as(admin), doomed.id, await confirm());
  assert.deepEqual(
    await one(
      "SELECT (SELECT count(*) FROM secret_versions WHERE project_id=$1)::int AS sv, (SELECT count(*) FROM secrets WHERE project_id=$1)::int AS s, (SELECT count(*) FROM run_auth_states WHERE project_id=$1)::int AS st, (SELECT count(*) FROM project_integrations WHERE project_id=$1 AND password_ciphertext IS NOT NULL)::int AS pi, (SELECT bool_and(NOT (document->>'enabled')::boolean) FROM project_integrations WHERE project_id=$1) AS disabled, (SELECT deleted_at IS NOT NULL FROM projects WHERE id=$1) AS deleted",
      [doomed.id],
    ),
    { sv: 0, s: 0, st: 0, pi: 0, disabled: true, deleted: true },
  );
  assert.deepEqual(await others(), before);
});

test('new references to missing secrets are still rejected with 23503', async () => {
  await assert.rejects(
    root.query(
      'INSERT INTO model_profile_versions(profile_id,version,document,credential_id) SELECT profile_id,99,document,$2 FROM model_profile_versions WHERE profile_id=$1 LIMIT 1',
      [model.id, randomUUID()],
    ),
    (error) =>
      error.code === '23503' && error.message === 'MODEL_CREDENTIAL_NOT_FOUND',
  );
  await assert.rejects(
    root.query(
      'INSERT INTO auth_profile_versions(project_id,auth_profile_id,version,document,secret_id,secret_version) SELECT project_id,auth_profile_id,99,document,$2,1 FROM auth_profile_versions WHERE project_id=$1 LIMIT 1',
      [project.id, randomUUID()],
    ),
    (error) =>
      error.code === '23503' && error.message === 'SECRET_VERSION_NOT_FOUND',
  );
  const run = newRun();
  await assert.rejects(
    root.query(
      "INSERT INTO runs(id,project_id,creator_id,display_url,raw_url_secret_id,raw_url_secret_version,status,phase,completion,effective_config,budget_used) VALUES($1,$2,$3,'https://fixture.p11.test/',$4,1,'queued','preflight','none',$5,$6)",
      [
        run.id,
        project.id,
        operator.id,
        randomUUID(),
        run.effectiveConfig,
        run.budgetUsed,
      ],
    ),
    (error) =>
      error.code === '23503' && error.message === 'SECRET_VERSION_NOT_FOUND',
  );
});
