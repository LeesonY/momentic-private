// Real PostgreSQL: replay assets (images/fonts/stylesheets a recorded page
// loaded) are stored once per project by content, written only under the task's
// lease (or the last fence of a stopped task), readable only by project members,
// and immutable.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AccountsRepository,
  Database,
  ModelRepository,
  ProjectRepository,
  SecretVault,
  migrate,
} from '@localqa/storage';
import { DEFAULT_LIMITS, smokeCase } from '@localqa/domain';
import { ArtifactStore, Coordinator, RuntimeClient } from '../dist/index.js';

const docker = (...args) => {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (result.status !== 0)
    throw new Error(`Docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
};
const proof = (lease) => ({
  taskId: lease.task.id,
  fencingToken: lease.fencingToken,
  leaseToken: lease.leaseToken,
  contextVersion: lease.contextVersion,
});
const file = (data, mediaType) => {
  const bytes = Buffer.from(data);
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    mediaType,
    data: bytes,
  };
};

test(
  'replay assets are stored once per project under the lease and served only to members',
  { timeout: 120000 },
  async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'localqa-replay-assets-'));
    let container;
    let db;
    try {
      let connection = process.env.LOCALQA_TEST_DATABASE_URL?.trim();
      if (!connection) {
        const password = randomBytes(24).toString('hex');
        const env = join(scratch, 'postgres.env');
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
        connection = `postgresql://localqa:${password}@127.0.0.1:${port}/localqa`;
      }
      let migrated = false;
      for (let i = 0; i < 60; i++) {
        try {
          await migrate(
            connection,
            new URL('../../storage/migrations/', import.meta.url),
          );
          migrated = true;
          break;
        } catch {
          await delay(200);
        }
      }
      assert.ok(migrated, 'isolated database migrations apply');
      db = new Database(connection);
      const vault = new SecretVault(1, new Map([[1, randomBytes(32)]]));
      const accounts = new AccountsRepository(db);
      const owner = await accounts.bootstrap({
        email: 'replay-assets@localqa.test',
        displayName: 'Replay assets test',
        password: 'ReplayAssetsFixture_123!',
      });
      const actor = { userId: owner.id };
      const outsider = await accounts.create(actor, {
        email: 'outsider@localqa.test',
        displayName: 'Not a member',
        password: 'OutsiderFixture_123!',
      });
      const project = await new ProjectRepository(db).create(actor, {
        name: 'Replay assets',
      });
      const models = new ModelRepository(db, vault);
      const model = await models.create(actor, {
        name: 'Unused fixture',
        endpoint: 'https://unused.example.test',
        configuredModelId: 'fixture',
        adapter: 'openai_compatible',
        dataBoundary: 'internal',
      });
      await models.grant(actor, project.id, model.id);
      const config = {
        allowedOrigins: ['https://fixture.test'],
        actionPolicy: 'non_submitting',
        budget: { ...DEFAULT_LIMITS, maxActiveSeconds: 1800 },
        environmentVersion: null,
        authProfileVersion: null,
        knowledgeVersionIds: [],
        models: Object.fromEntries(
          [
            'coordinator',
            'explorer',
            'executor',
            'assertion',
            'reproducer',
          ].map((role) => [
            role,
            { profileId: model.id, version: model.version },
          ]),
        ),
      };
      const coordinator = new Coordinator({ db, vault, serviceActor: actor });
      const definition = smokeCase(
        { id: randomUUID(), projectId: project.id },
        'https://fixture.test/login',
      );
      const run = await coordinator.start(
        actor,
        { projectId: project.id, targetUrl: 'https://fixture.test/login' },
        config,
        randomUUID(),
        [definition],
      );
      const root = join(scratch, 'artifacts');
      const artifacts = new ArtifactStore(root);
      const runtime = new RuntimeClient(
        coordinator,
        { projectId: project.id, workerId: 'replay-assets-worker' },
        artifacts,
      );
      const preflight = await runtime.claim();
      await runtime.finish(proof(preflight), {
        stage: 'preflight',
        checked: true,
      });
      await coordinator.tick(project.id);
      const executor = await runtime.claim();
      assert.equal(executor.task.role, 'executor');
      const live = proof(executor);

      const logo = file('png-logo-bytes', 'image/png');
      const icons = file('woff2-icon-font', 'font/woff2');
      const css = file('.a{background:url(bg.png)}', 'text/css');

      // Refused before anything is written: a wrong hash, a type the app
      // must never serve, an empty file, an older fence.
      for (const bad of [
        { ...logo, sha256: 'f'.repeat(64) },
        { ...file('<html>', 'text/html') },
        { ...file('<svg/>', 'image/svg+xml'), data: Buffer.alloc(0) },
      ])
        await assert.rejects(
          runtime.saveReplayAssets(live, [bad]),
          (error) => error.code === 'VALIDATION_ERROR',
        );
      await assert.rejects(
        runtime.saveReplayAssets(
          { ...live, fencingToken: live.fencingToken - 1 },
          [logo],
        ),
        (error) => ['LEASE_EXPIRED', 'VALIDATION_ERROR'].includes(error.code),
        'an older fence cannot write',
      );
      assert.throws(
        () => readdirSync(join(root, project.id, 'replay-assets')),
        'nothing reached the disk',
      );

      const saved = await runtime.saveReplayAssets(live, [logo, icons, logo]);
      assert.deepEqual(saved.sort(), [logo.sha256, icons.sha256].sort());
      assert.deepEqual(
        await runtime.saveReplayAssets(live, [logo, css]),
        [logo.sha256, css.sha256],
        'a second save of the same bytes is accepted and adds only the new one',
      );
      assert.equal(
        readdirSync(join(root, project.id, 'replay-assets')).length,
        3,
        'one file per content, no temporaries left',
      );
      assert.equal(
        readFileSync(
          join(root, project.id, 'replay-assets', icons.sha256),
        ).equals(icons.data),
        true,
      );
      const rows = await db.actor(
        actor,
        async (client) =>
          (
            await client.query(
              'SELECT sha256,media_type,bytes FROM replay_assets WHERE project_id=$1 ORDER BY media_type',
              [project.id],
            )
          ).rows,
      );
      assert.deepEqual(
        rows.map((row) => [row.media_type, row.bytes]),
        [
          ['font/woff2', icons.data.length],
          ['image/png', logo.data.length],
          ['text/css', css.data.length],
        ],
      );
      // Members read them; someone outside the project sees nothing.
      const hidden = await db.actor(
        { userId: outsider.id },
        async (client) =>
          (await client.query('SELECT count(*)::int AS n FROM replay_assets'))
            .rows[0].n,
      );
      assert.equal(hidden, 0);
      // Rows never change: the file name is the content.
      await assert.rejects(
        db.actor(actor, (client) =>
          client.query(
            "UPDATE replay_assets SET media_type='image/gif' WHERE project_id=$1",
            [project.id],
          ),
        ),
      );

      // Read back: the bytes, or nothing when the file was tampered with.
      assert.equal(
        (
          await artifacts.readReplayAsset({
            projectId: project.id,
            sha256: logo.sha256,
            byteLength: logo.data.length,
          })
        ).equals(logo.data),
        true,
      );
      writeFileSync(
        join(root, project.id, 'replay-assets', css.sha256),
        '.a{background:url(evil.png)}',
      );
      await assert.rejects(
        artifacts.readReplayAsset({
          projectId: project.id,
          sha256: css.sha256,
          byteLength: css.data.length,
        }),
      );
      // A damaged file is written again by the next task that saw the bytes.
      await runtime.saveReplayAssets(live, [css]);
      assert.equal(
        (
          await artifacts.readReplayAsset({
            projectId: project.id,
            sha256: css.sha256,
            byteLength: css.data.length,
          })
        ).equals(css.data),
        true,
      );

      // A stopped task: assets under the last fence, then its manifest is
      // attached with the stopped recording and named by assetsArtifactId.
      const manifestBytes = Buffer.from(
        JSON.stringify([
          {
            url: 'https://fixture.test/assets/logo.png',
            sha256: logo.sha256,
            mediaType: 'image/png',
            bytes: logo.data.length,
          },
        ]),
      );
      const rrwebBytes = gzipSync(
        Buffer.from(
          JSON.stringify([
            { type: 4, data: { href: 'https://fixture.test/' }, timestamp: 1 },
            { type: 2, data: { node: {} }, timestamp: 2 },
          ]),
        ),
      );
      const artifactFor = (kind, bytes) => ({
        id: randomUUID(),
        projectId: project.id,
        runId: run.id,
        taskId: executor.task.id,
        caseId: definition.id,
        stepId: null,
        snapshotId: null,
        kind,
        status: kind === 'rrweb' ? 'degraded' : 'available',
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        contentUrl: null,
        redaction: 'applied',
        error: null,
        createdAt: new Date().toISOString(),
      });
      const rrweb = {
        artifact: artifactFor('rrweb', rrwebBytes),
        bytes: rrwebBytes,
      };
      const manifest = {
        artifact: artifactFor('rrweb_assets', manifestBytes),
        bytes: manifestBytes,
      };
      const recording = {
        taskId: executor.task.id,
        status: 'degraded',
        rrwebArtifactId: rrweb.artifact.id,
        consoleArtifactId: null,
        networkArtifactId: null,
        assetsArtifactId: manifest.artifact.id,
        startedAt: '2026-10-20T06:53:00.000Z',
        endedAt: '2026-10-20T06:53:01.000Z',
        viewport: { width: 1280, height: 720 },
        error: '任务被中止（CANCELLED），录像只到中止时刻',
      };
      await assert.rejects(
        runtime.saveReplayAssets(live, [file('later', 'image/gif')], true),
        (error) => error.code === 'POLICY_DENIED',
        'a healthy running task has no stopped-recording fence',
      );
      await coordinator.cancel(actor, project.id, run.id);
      await coordinator.tick(project.id);
      const late = file('gif-after-cancel', 'image/gif');
      assert.deepEqual(await runtime.saveReplayAssets(live, [late], true), [
        late.sha256,
      ]);
      await assert.rejects(
        runtime.saveStoppedRecording(live, [rrweb, manifest], {
          ...recording,
          assetsArtifactId: rrweb.artifact.id,
        }),
        (error) => error.code === 'VALIDATION_ERROR',
        'assetsArtifactId must name the rrweb_assets artifact',
      );
      await runtime.saveStoppedRecording(live, [rrweb, manifest], recording);
      const job = await coordinator.tx(
        async (client) =>
          (
            await client.query('SELECT result FROM jobs WHERE id=$1', [
              executor.task.id,
            ])
          ).rows[0],
      );
      assert.equal(
        job.result.taskRecording.assetsArtifactId,
        manifest.artifact.id,
      );
    } finally {
      await db?.close().catch(() => {});
      if (container) docker('rm', '-f', container);
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);
