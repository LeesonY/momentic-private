import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LocalVolumeArtifactStore, unpackZip } from '@localqa/report';
import { StorageError } from '@localqa/storage';
import { Router } from '../dist/router.js';
import { registerExecutionRoutes } from '../dist/routes/execution.js';

const sample = JSON.parse(
  readFileSync(
    new URL('../../../docs/examples/report.sample.json', import.meta.url),
  ),
);

const router = new Router();
registerExecutionRoutes(router);

function createExportFixture({
  artifactsRoot,
  artifacts = [],
  roleByTx = () => 'operator',
  runVisibleByTx = () => true,
  failInsert = false,
}) {
  const run = {
    ...sample.run,
    status: 'completed',
    terminationReason: 'normal',
  };
  let inTx = false;
  let txCount = 0;
  const txLogs = [];
  const zlibStates = [];
  const blobStateAtTxStart = [];
  const insertedExports = [];

  const hook = createHook({
    init(_asyncId, type) {
      if (type === 'ZLIB') {
        zlibStates.push({ inTx, txCount });
      }
    },
  });

  async function listRunFiles() {
    const dir = join(artifactsRoot, run.projectId, run.id);
    try {
      return (await readdir(dir)).filter((name) => !name.startsWith('.'));
    } catch {
      return [];
    }
  }

  const db = {
    async actor(_actor, fn) {
      txCount += 1;
      const currentTx = txCount;
      const filesAtStart = await listRunFiles();
      blobStateAtTxStart.push({ tx: currentTx, files: filesAtStart });
      const statements = [];
      txLogs.push({ tx: currentTx, statements });
      inTx = true;
      try {
        return await fn({
          async query(sql, values) {
            statements.push(sql);
            if (sql.includes('SELECT project_id FROM runs')) {
              return {
                rows: runVisibleByTx(currentTx)
                  ? [{ project_id: run.projectId }]
                  : [],
              };
            }
            if (sql.includes('AS role FROM projects')) {
              return { rows: [{ role: roleByTx(currentTx) }] };
            }
            if (sql.includes('AS dto FROM runs'))
              return { rows: [{ dto: run }] };
            if (sql.includes('SELECT id, document FROM run_cases'))
              return { rows: [] };
            if (sql.includes('public.run_final_valid_verdicts(')) {
              assert.equal(
                sql,
                'SELECT id, case_id, attempt_id, document FROM public.run_final_valid_verdicts($1, $2)',
              );
              assert.deepEqual(values, [run.projectId, run.id]);
              return { rows: [] };
            }
            if (sql.includes('FROM case_attempts')) return { rows: [] };
            if (sql.includes('FROM findings')) return { rows: [] };
            if (sql.includes('FROM reproductions')) return { rows: [] };
            if (sql.includes('FROM artifacts')) {
              return { rows: artifacts.map((document) => ({ document })) };
            }
            if (sql.includes('FROM steps')) return { rows: [] };
            if (sql.includes('FROM model_requests')) return { rows: [] };
            if (sql.includes('FROM run_sessions')) return { rows: [] };
            if (
              sql.includes("role = 'finalizer'") ||
              sql.includes("role='finalizer'")
            )
              return { rows: [] };
            if (sql.includes('a.business_write_kind')) return { rows: [] };
            if (sql.startsWith('INSERT INTO artifacts')) {
              if (failInsert)
                throw new Error('simulated artifact insert failure');
              return { rowCount: 1 };
            }
            if (sql.startsWith('INSERT INTO exports')) {
              if (failInsert)
                throw new Error('simulated export insert failure');
              insertedExports.push({ doc: values[3], report: values[4] });
              return { rowCount: 1 };
            }
            throw new Error(`Unexpected SQL: ${sql}`);
          },
        });
      } finally {
        inTx = false;
      }
    },
  };

  const pathname = `/api/v1/runs/${run.id}/exports`;
  const route = router.match('POST', pathname);

  return {
    run,
    txLogs,
    zlibStates,
    blobStateAtTxStart,
    insertedExports,
    listRunFiles,
    async postExport(format) {
      const res = {};
      hook.enable();
      try {
        const body = await route.handler({
          method: 'POST',
          pathname,
          params: route.params,
          headers: { cookie: 'session=p32-test-cookie' },
          body: { format },
          res,
          api: {
            accountsRepo: {
              authenticate: async () => ({ id: run.creatorId }),
            },
            db,
            artifacts: { root: artifactsRoot },
          },
        });
        return { statusCode: res.statusCode, body };
      } finally {
        hook.disable();
      }
    },
  };
}

test('POST /api/v1/runs/{runId}/exports packs ZIP and writes blob strictly outside DB transactions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'p32-api-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalVolumeArtifactStore(root);

  const screenshotId = randomUUID();
  const payload = Buffer.from('PNG-evidence-data-'.repeat(4000), 'utf8');
  const sha = createHash('sha256').update(payload).digest('hex');
  const artifactDoc = await store.put(
    {
      id: screenshotId,
      projectId: sample.run.projectId,
      runId: sample.run.id,
      kind: 'screenshot',
      redaction: 'not_needed',
      bytes: payload.byteLength,
      sha256: sha,
    },
    payload,
  );

  const fx = createExportFixture({
    artifactsRoot: root,
    artifacts: [artifactDoc],
  });

  const { statusCode, body } = await fx.postExport('zip');
  assert.equal(statusCode, 202);
  assert.equal(body.status, 'ready');
  assert.equal(body.format, 'zip');
  assert.ok(body.artifactId);

  // Must use exactly 2 short transactions: Phase 1 read + Phase 3 write
  assert.equal(fx.txLogs.length, 2);
  assert.ok(
    fx.txLogs[0].statements.some((sql) =>
      sql.includes('public.run_final_valid_verdicts($1, $2)'),
    ),
    'Phase 1 report projection should exercise the scoped SECURITY DEFINER verdict read',
  );
  assert.equal(
    fx.txLogs[0].statements.some((s) => s.startsWith('INSERT INTO')),
    false,
    'Phase 1 read tx must not insert rows',
  );
  assert.ok(
    fx.txLogs[1].statements.some((s) => s.startsWith('INSERT INTO artifacts')),
    'Phase 3 write tx must insert artifacts',
  );
  assert.ok(
    fx.txLogs[1].statements.some((s) => s.startsWith('INSERT INTO exports')),
    'Phase 3 write tx must insert exports',
  );

  // Hard assertion: ALL libuv ZLIB compression ran outside any DB transaction!
  assert.ok(
    fx.zlibStates.length >= 4,
    `expected async ZLIB for report.json/report.md/manifest.json/artifact, got ${fx.zlibStates.length}`,
  );
  for (const state of fx.zlibStates) {
    assert.equal(
      state.inTx,
      false,
      'ZIP deflateRaw must NEVER run inside a DB transaction',
    );
    assert.equal(
      state.txCount,
      1,
      'ZIP deflateRaw must run between Phase 1 (tx 1) and Phase 3 (tx 2)',
    );
  }

  // Hard assertion: ZIP blob was written to disk BEFORE Phase 3 write tx opened
  assert.deepEqual(fx.blobStateAtTxStart[0].files, [screenshotId]);
  assert.ok(
    fx.blobStateAtTxStart[1].files.includes(body.artifactId),
    'ZIP blob must already exist on disk before Phase 3 write tx opens',
  );

  // Unpack written ZIP and verify integrity + SHA-256
  const zipBytes = await store.get(
    fx.run.projectId,
    fx.run.id,
    body.artifactId,
  );
  const extracted = unpackZip(zipBytes);
  assert.ok(extracted.has('report.json'));
  assert.ok(extracted.has('report.md'));
  assert.ok(extracted.has('manifest.json'));
  const entry = extracted.get(`artifacts/${screenshotId}.png`);
  assert.ok(entry);
  assert.equal(createHash('sha256').update(entry.data).digest('hex'), sha);
  assert.deepEqual(entry.data, payload);
});

test('POST /api/v1/runs/{runId}/exports rejects viewer in Phase 1 before any ZIP or disk write', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'p32-api-export-viewer-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fx = createExportFixture({
    artifactsRoot: root,
    roleByTx: () => 'viewer',
  });

  await assert.rejects(
    () => fx.postExport('zip'),
    (err) => err instanceof StorageError && err.code === 'FORBIDDEN',
  );
  assert.equal(fx.txLogs.length, 1, 'viewer rejected in Phase 1');
  assert.equal(
    fx.zlibStates.length,
    0,
    'no ZIP compression for unauthorized viewer',
  );
  assert.deepEqual(await fx.listRunFiles(), [], 'no files written to disk');
});

test('POST /api/v1/runs/{runId}/exports deletes orphan blob when Phase 3 write tx fails', async (t) => {
  const scenarios = [
    {
      name: 'run deleted concurrently before Phase 3',
      format: 'zip',
      opts: { runVisibleByTx: (tx) => tx === 1 },
      checkErr: (err) =>
        err instanceof StorageError && err.code === 'NOT_FOUND',
    },
    {
      name: 'role downgraded to viewer before Phase 3',
      format: 'zip',
      opts: { roleByTx: (tx) => (tx === 1 ? 'operator' : 'viewer') },
      checkErr: (err) =>
        err instanceof StorageError && err.code === 'FORBIDDEN',
    },
    {
      name: 'DB insert error on JSON export',
      format: 'json',
      opts: { failInsert: true },
      checkErr: (err) => /simulated artifact insert failure/.test(err.message),
    },
  ];

  for (const scenario of scenarios) {
    const root = await mkdtemp(join(tmpdir(), 'p32-api-export-orphan-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    const fx = createExportFixture({
      artifactsRoot: root,
      ...scenario.opts,
    });

    await assert.rejects(
      () => fx.postExport(scenario.format),
      scenario.checkErr,
      scenario.name,
    );
    assert.equal(fx.txLogs.length, 2, scenario.name);
    assert.equal(
      fx.blobStateAtTxStart[1].files.length,
      1,
      `blob should exist before Phase 3 fails (${scenario.name})`,
    );
    assert.deepEqual(
      await fx.listRunFiles(),
      [],
      `orphan blob must be cleaned up after Phase 3 failure (${scenario.name})`,
    );
  }
});

test('POST /api/v1/runs/{runId}/exports preserves disk-missing replay degradation warning when checking evidence outside tx', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'p32-api-export-missing-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Trace row says status='available' in DB, but binary file does not exist on disk.
  const missingTrace = {
    id: randomUUID(),
    projectId: sample.run.projectId,
    runId: sample.run.id,
    kind: 'trace',
    status: 'available',
    bytes: 1024,
    sha256: 'a'.repeat(64),
    contentUrl: null,
    redaction: 'not_needed',
    error: null,
    createdAt: new Date().toISOString(),
    taskId: null,
    stepId: null,
    caseId: null,
    snapshotId: null,
  };

  const fx = createExportFixture({
    artifactsRoot: root,
    artifacts: [missingTrace],
  });

  const { statusCode, body } = await fx.postExport('zip');
  assert.equal(statusCode, 202);
  assert.equal(fx.insertedExports.length, 1);

  const snapshotReport = fx.insertedExports[0].report;
  assert.ok(
    snapshotReport.warnings.some((w) => w.includes('degraded to step events')),
    `missing trace on disk must still emit replay degradation warning: ${JSON.stringify(snapshotReport.warnings)}`,
  );

  const zipBytes = await new LocalVolumeArtifactStore(root).get(
    fx.run.projectId,
    fx.run.id,
    body.artifactId,
  );
  const extracted = unpackZip(zipBytes);
  const manifest = JSON.parse(
    extracted.get('manifest.json').data.toString('utf8'),
  );
  assert.equal(manifest.missingArtifacts, 1);
  assert.equal(manifest.availableArtifacts, 0);
});
