import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import {
  ExportService,
  LocalVolumeArtifactStore,
  createOfflineZipArchive,
  packZip,
  packZipAsync,
  unpackZip,
  verifyUnpackedZip,
} from '../dist/index.js';

function makeMinimalReport(projectId, runId, artifacts = []) {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    example: false,
    generatedAt: now,
    run: {
      id: runId,
      projectId,
      creatorId: randomUUID(),
      targetUrl: 'http://localhost:8080/test',
      status: 'completed',
      phase: 'finalize',
      completion: 'complete',
      terminationReason: 'normal',
      contextVersion: 1,
      version: 1,
      createdAt: now,
      updatedAt: now,
      effectiveConfig: {
        allowedOrigins: ['http://localhost:8080'],
        actionPolicy: 'non_submitting',
        budget: {
          maxCases: 4,
          maxPages: 4,
          maxDepth: 2,
          maxActiveSeconds: 300,
          maxActionsPerCase: 10,
          maxActions: 40,
          maxModelCalls: 20,
          maxReproductions: 2,
          concurrency: 1,
          maxTotalTokens: 100000,
        },
        environmentVersion: null,
        authProfileVersion: null,
        knowledgeVersionIds: [],
        models: {
          coordinator: { profileId: randomUUID(), version: 1 },
          explorer: { profileId: randomUUID(), version: 1 },
          executor: { profileId: randomUUID(), version: 1 },
          assertion: { profileId: randomUUID(), version: 1 },
          reproducer: { profileId: randomUUID(), version: 1 },
        },
      },
      budgetUsed: {
        activeSeconds: 5,
        actions: 1,
        modelCalls: 1,
        reproductions: 0,
        totalTokens: 50,
      },
    },
    summary: {
      planned: 0,
      passed: 0,
      issueFound: 0,
      blocked: 0,
      inconclusive: 0,
      notRun: 0,
      attempted: 0,
      evaluated: 0,
      passRate: null,
      attemptRate: null,
    },
    cases: [],
    findings: [],
    reproductions: [],
    artifacts,
    modelUsage: [],
    coverageGaps: [],
    cleanupStatus: 'not_required',
    warnings: [],
  };
}

test('packZipAsync uses libuv async deflateRaw and produces standard ZIP byte-identical to packZip', async (t) => {
  const compressible = Buffer.from('A'.repeat(3 * 1024 * 1024), 'utf8'); // > 2 MiB to exercise chunked CRC-32
  const incompressible = randomBytes(4096);
  const entries = [
    { name: 'report.json', data: JSON.stringify({ ok: true }) },
    { name: 'artifacts/large.txt', data: compressible },
    { name: 'artifacts/random.bin', data: incompressible },
  ];

  let zlibResources = 0;
  const hook = createHook({
    init(_asyncId, type) {
      if (type === 'ZLIB') zlibResources += 1;
    },
  }).enable();

  let ticks = 0;
  let active = true;
  const tick = () => {
    if (!active) return;
    ticks += 1;
    setImmediate(tick);
  };
  setImmediate(tick);

  let asyncZip;
  try {
    asyncZip = await packZipAsync(entries);
  } finally {
    active = false;
    hook.disable();
  }

  assert.ok(
    zlibResources >= entries.length,
    `expected libuv ZLIB per entry, got ${zlibResources}`,
  );
  assert.ok(ticks >= 1, 'event loop should advance during async ZIP packing');

  // Byte-for-byte parity with synchronous packZip
  const syncZip = packZip(entries);
  assert.deepEqual(asyncZip, syncZip);

  // Standard unpack + CRC-32 + SHA-256 check
  const unpacked = unpackZip(asyncZip);
  assert.equal(unpacked.size, 3);
  assert.equal(
    unpacked.get('artifacts/large.txt').crc32,
    crc32(compressible) >>> 0,
  );
  assert.deepEqual(unpacked.get('artifacts/large.txt').data, compressible);
  assert.deepEqual(unpacked.get('artifacts/random.bin').data, incompressible);

  // Verify with system unzip -t if installed
  const dir = await mkdtemp(join(tmpdir(), 'p32-zip-verify-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const zipPath = join(dir, 'out.zip');
  await writeFile(zipPath, asyncZip);
  const probe = spawnSync('unzip', ['-t', zipPath], { encoding: 'utf8' });
  if (!probe.error) {
    assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  }
});

test('createOfflineZipArchive and ExportService prepare/persist verify checksums and clean up orphan blobs on DB failure', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'p32-export-service-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new LocalVolumeArtifactStore(dir);
  const service = new ExportService({ artifactStore: store });

  const projectId = randomUUID();
  const runId = randomUUID();
  const goodId = randomUUID();
  const goodData = Buffer.from('Screenshot-payload-'.repeat(150_000), 'utf8'); // ~2.85 MiB
  const goodSha = createHash('sha256').update(goodData).digest('hex');

  const stored = await store.put(
    {
      id: goodId,
      projectId,
      runId,
      kind: 'screenshot',
      redaction: 'not_needed',
      bytes: goodData.byteLength,
      sha256: goodSha,
    },
    goodData,
  );

  const report = makeMinimalReport(projectId, runId, [stored]);
  const manifest = new Map([
    [
      goodId,
      {
        id: goodId,
        kind: 'screenshot',
        status: 'available',
        bytes: goodData.byteLength,
        sha256: goodSha,
        relativePath: `artifacts/${goodId}.png`,
        error: null,
      },
    ],
  ]);

  // 1. Offline ZIP archive roundtrip + verifyUnpackedZip
  const { zipBuffer, manifestDocument } = await createOfflineZipArchive(
    report,
    manifest,
    store,
  );
  assert.equal(manifestDocument.availableArtifacts, 1);
  const verification = verifyUnpackedZip(zipBuffer, manifest, report);
  assert.equal(
    verification.verified,
    true,
    JSON.stringify(verification.errors),
  );

  // 2. prepareZipExport writes blob outside any DB client; persistZipExport writes DB rows
  const prepared = await service.prepareZipExport(report, manifest, {
    retainDays: 14,
  });
  assert.equal(
    await store.exists(projectId, runId, prepared.zipArtifact.id),
    true,
  );
  const queries = [];
  const fakeClient = {
    async query(sql, params) {
      queries.push({ sql, params });
      return { rowCount: 1, rows: [] };
    },
  };
  const persisted = await service.persistZipExport(
    fakeClient,
    report,
    prepared,
  );
  assert.equal(persisted.id, prepared.exportRecord.id);
  assert.equal(queries.length, 2);
  assert.match(queries[0].sql, /^INSERT INTO artifacts/);
  assert.match(queries[1].sql, /^INSERT INTO exports/);
  assert.equal(queries[1].params[4], report);

  // 3. exportZip cleans up orphan blob if DB insert fails
  let createdZipId = null;
  const trackingStore = {
    checksum: (d) => store.checksum(d),
    get: (p, r, id) => store.get(p, r, id),
    exists: (p, r, id) => store.exists(p, r, id),
    delete: (p, r, id) => store.delete(p, r, id),
    getRunTotalBytes: (p, r) => store.getRunTotalBytes(p, r),
    async put(meta, data) {
      createdZipId = meta.id;
      return store.put(meta, data);
    },
  };
  const failingService = new ExportService({ artifactStore: trackingStore });
  await assert.rejects(
    () =>
      failingService.exportZip(
        {
          async query() {
            throw new Error('simulated DB insert failure');
          },
        },
        report,
        manifest,
      ),
    /simulated DB insert failure/,
  );
  assert.ok(createdZipId);
  assert.equal(
    await store.exists(projectId, runId, createdZipId),
    false,
    'orphan ZIP blob must be deleted when DB insert fails',
  );
});
