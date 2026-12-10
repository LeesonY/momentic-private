import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { SecretVault, hashPayload } from '@localqa/storage';
import { CandidateVerifier } from '../dist/candidate-verifier.js';

const ORIGIN = 'https://93.184.216.34';
const PAGE_URL = `${ORIGIN}/product`;
const PAGE_ID = '22222222-2222-4222-8222-222222222222';
const PNG_HEADER = Buffer.from('89504e470d0a1a0a', 'hex');

function makeLargeSnapshot(stepIndex, displayUrl = PAGE_URL) {
  // ~180KB snapshot (under the 240KB cap) to make hashing/JSON serialization non-trivial.
  const nodes = Array.from({ length: 120 }, (_, nodeIndex) => ({
    nodeId: `main_node_${stepIndex}_${nodeIndex}`,
    frameId: 'main',
    role: nodeIndex % 2 === 0 ? 'button' : 'paragraph',
    name: `Item ${stepIndex}-${nodeIndex} ${'label-'.repeat(40)}`,
    text: `Content ${stepIndex}-${nodeIndex} ${'payload-segment-'.repeat(55)}`,
    visible: true,
    enabled: true,
    bounds: { left: 0, top: nodeIndex * 24, width: 320, height: 22 },
  }));
  return {
    snapshotId: randomUUID(),
    pageId: PAGE_ID,
    frameIds: ['main'],
    displayUrl,
    title: `Candidate Page Step ${stepIndex}`,
    responseStatus: 200,
    capturedAt: new Date(1_760_000_000_000 + stepIndex * 1000).toISOString(),
    stateVersion: stepIndex + 1,
    viewport: { width: 1280, height: 720 },
    nodes,
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  };
}

function makeFakePng(seed, sizeBytes = 512 * 1024) {
  const buf = randomBytes(sizeBytes);
  PNG_HEADER.copy(buf, 0);
  buf.writeUInt32BE(seed, 8);
  return buf;
}

function makeCandidateDocument(assertCount, expectedUrl = PAGE_URL) {
  const criteria = Array.from({ length: assertCount }, (_, index) => ({
    id: `crit_${index}`,
    kind: 'url_matches',
    description: `Check URL ${index}`,
    sourceKind: 'user_spec',
    sourceRef: 'unit-test',
    expectedValue: expectedUrl,
  }));
  const steps = [
    { kind: 'navigate', url: PAGE_URL },
    ...criteria.map((criterion) => ({
      kind: 'assert',
      criterionId: criterion.id,
    })),
  ];
  return {
    schemaVersion: 1,
    kind: 'localqa/test',
    id: 'candidate-unit-case',
    name: 'Candidate precomputation test',
    criteria,
    steps,
  };
}

function createHarness({
  assertCount = 10,
  expectedUrl = PAGE_URL,
  screenshotBytes = 512 * 1024,
  failVaultAtCall = null,
} = {}) {
  const projectId = randomUUID();
  const verificationId = randomUUID();
  const caseId = randomUUID();
  const caseVersionId = randomUUID();
  const userId = randomUUID();
  const document = makeCandidateDocument(assertCount, expectedUrl);
  const candidateSha = hashPayload(document);

  const realVault = new SecretVault(1, new Map([[1, randomBytes(32)]]));
  const timeline = [];
  const insertedEvidence = [];
  const updates = [];
  const screenshotsByStep = new Map();
  const snapshotsByStep = new Map();

  let workerTxCount = 0;
  let activeTx = null;
  let encryptCalls = 0;
  let encryptCallsInsideTx = 0;
  let persistTxDurationMs = 0;

  const vault = {
    encrypt(plaintext, context) {
      encryptCalls += 1;
      if (activeTx !== null) encryptCallsInsideTx += 1;
      timeline.push({
        event: 'vault:encrypt',
        activeTx,
        secretId: context.secretId,
      });
      if (failVaultAtCall !== null && encryptCalls === failVaultAtCall) {
        throw new Error('SIMULATED_VAULT_FAILURE');
      }
      return realVault.encrypt(plaintext, context);
    },
    decrypt(payload, context) {
      return realVault.decrypt(payload, context);
    },
  };

  const db = {
    async worker(_scope, fn) {
      workerTxCount += 1;
      const txLabel = workerTxCount === 1 ? 'claim' : 'persist';
      activeTx = txLabel;
      timeline.push({ event: `tx:${txLabel}:start` });
      const startedAt = performance.now();
      try {
        return await fn({
          async query(sql, params = []) {
            if (txLabel === 'claim') {
              if (sql.includes('SELECT v.id')) {
                return {
                  rows: [
                    {
                      id: verificationId,
                      project_id: projectId,
                      case_id: caseId,
                      case_version_id: caseVersionId,
                      candidate_sha256: candidateSha,
                      requested_by: userId,
                      document,
                      fencing_token: '1',
                    },
                  ],
                  rowCount: 1,
                };
              }
              if (sql.includes('RETURNING fencing_token')) {
                return { rows: [{ fencing_token: '2' }], rowCount: 1 };
              }
              return { rows: [], rowCount: 0 };
            }
            if (sql.includes('INSERT INTO repair_candidate_evidence')) {
              timeline.push({
                event: 'sql:insert_evidence',
                stepIndex: params[5],
              });
              insertedEvidence.push(params);
              return { rows: [], rowCount: 1 };
            }
            if (sql.includes('UPDATE repair_candidate_verifications')) {
              timeline.push({ event: 'sql:update_verification' });
              updates.push(params);
              return { rows: [], rowCount: 1 };
            }
            throw new Error(`Unexpected SQL in worker tx (${txLabel}): ${sql}`);
          },
        });
      } finally {
        if (txLabel === 'persist') {
          persistTxDurationMs = performance.now() - startedAt;
        }
        timeline.push({ event: `tx:${txLabel}:end` });
        activeTx = null;
      }
    },
    async actor(_actor, fn) {
      activeTx = 'actor';
      timeline.push({ event: 'tx:actor:start' });
      try {
        return await fn({
          async query(sql) {
            if (sql.includes('project_role')) {
              return { rows: [{ role: 'owner' }], rowCount: 1 };
            }
            if (sql.includes('FROM repair_candidate_verifications v')) {
              return {
                rows: [
                  {
                    status: 'draft',
                    project_status: 'active',
                    user_disabled: false,
                    hash: candidateSha,
                    proposal_status: 'approved',
                    maintenance_id: null,
                    maintenance_source_id: null,
                    maintenance_source_sha256: null,
                    source_id: null,
                    source_status: null,
                    source_sha256: null,
                  },
                ],
                rowCount: 1,
              };
            }
            throw new Error(`Unexpected SQL in actor tx: ${sql}`);
          },
        });
      } finally {
        timeline.push({ event: 'tx:actor:end' });
        activeTx = null;
      }
    },
  };

  let stepCursor = 0;
  let assertCursor = 0;
  const browser = {
    async createSession() {
      return {
        activePageId: PAGE_ID,
        async executeTool(_call) {
          const currentStep = stepCursor;
          stepCursor += 1;
          const snapshot = makeLargeSnapshot(currentStep, PAGE_URL);
          snapshotsByStep.set(currentStep, snapshot);
          return {
            status: 'succeeded',
            data: snapshot,
            reasonCode: null,
          };
        },
        getPageById() {
          return {
            locator: () => ({}),
            async screenshot() {
              const stepIdx = stepCursor - 1;
              const png = makeFakePng(assertCursor++, screenshotBytes);
              screenshotsByStep.set(stepIdx, png);
              return png;
            },
          };
        },
        async close() {},
      };
    },
  };

  const verifier = new CandidateVerifier(
    db,
    { userId, role: 'admin' },
    browser,
    'worker-unit-1',
    vault,
  );

  return {
    verifier,
    projectId,
    verificationId,
    caseVersionId,
    candidateSha,
    realVault,
    timeline,
    insertedEvidence,
    updates,
    screenshotsByStep,
    snapshotsByStep,
    stats: () => ({
      workerTxCount,
      encryptCalls,
      encryptCallsInsideTx,
      persistTxDurationMs,
    }),
  };
}

test('CandidateVerifier precomputes screenshot encryption, sha256, and snapshot hashing before entering db.worker transaction', async (t) => {
  const harness = createHarness({
    assertCount: 10,
    screenshotBytes: 512 * 1024,
  });

  const handled = await harness.verifier.once(harness.projectId);
  assert.equal(handled, true);

  const stats = harness.stats();
  assert.equal(stats.workerTxCount, 2, 'claim tx + persist tx');
  assert.equal(stats.encryptCalls, 10, 'all 10 assert screenshots encrypted');
  assert.equal(
    stats.encryptCallsInsideTx,
    0,
    'vault.encrypt must NEVER be called while holding a DB transaction',
  );

  // Strict ordering proof: every vault.encrypt occurred BEFORE tx:persist:start.
  const persistStartIndex = harness.timeline.findIndex(
    (entry) => entry.event === 'tx:persist:start',
  );
  assert.ok(persistStartIndex > 0, 'persist transaction must have started');
  const encryptIndices = harness.timeline
    .map((entry, idx) => (entry.event === 'vault:encrypt' ? idx : -1))
    .filter((idx) => idx >= 0);
  assert.equal(encryptIndices.length, 10);
  assert.ok(
    encryptIndices.every((idx) => idx < persistStartIndex),
    'every vault.encrypt call must complete before tx:persist:start',
  );

  // Verify persisted evidence rows (1 navigate + 10 assert = 11 rows) are exact.
  assert.equal(harness.insertedEvidence.length, 11);
  for (let stepIndex = 0; stepIndex < 11; stepIndex += 1) {
    const params = harness.insertedEvidence[stepIndex];
    const [
      id,
      projectId,
      verificationId,
      caseVersionId,
      fencingToken,
      rowStepIndex,
      stepKind,
      criterionId,
      criterionPassed,
      snapshotId,
      snapshotDocument,
      snapshotSha256,
      screenshotSha256,
      screenshotBytes,
      screenshotCiphertext,
      screenshotNonce,
      screenshotAuthTag,
      screenshotKeyVersion,
    ] = params;

    const expectedSnapshot = harness.snapshotsByStep.get(stepIndex);
    assert.equal(projectId, harness.projectId);
    assert.equal(verificationId, harness.verificationId);
    assert.equal(caseVersionId, harness.caseVersionId);
    assert.equal(fencingToken, '2');
    assert.equal(rowStepIndex, stepIndex);
    assert.equal(snapshotId, expectedSnapshot.snapshotId);
    // Snapshot document is pre-serialized JSON string outside the DB transaction.
    assert.equal(typeof snapshotDocument, 'string');
    assert.deepEqual(JSON.parse(snapshotDocument), expectedSnapshot);
    assert.equal(snapshotSha256, hashPayload(expectedSnapshot));

    if (stepIndex === 0) {
      assert.equal(stepKind, 'navigate');
      assert.equal(criterionId, null);
      assert.equal(criterionPassed, null);
      assert.equal(screenshotSha256, null);
      assert.equal(screenshotBytes, null);
      assert.equal(screenshotCiphertext, null);
      assert.equal(screenshotNonce, null);
      assert.equal(screenshotAuthTag, null);
      assert.equal(screenshotKeyVersion, null);
    } else {
      assert.equal(stepKind, 'assert');
      assert.equal(criterionId, `crit_${stepIndex - 1}`);
      assert.equal(criterionPassed, true);
      const originalPng = harness.screenshotsByStep.get(stepIndex);
      assert.equal(screenshotBytes, originalPng.length);
      assert.equal(
        screenshotSha256,
        createHash('sha256').update(originalPng).digest('hex'),
      );
      assert.ok(Buffer.isBuffer(screenshotCiphertext));
      assert.equal(
        screenshotCiphertext.subarray(0, 8).equals(PNG_HEADER),
        false,
        'screenshot must be encrypted at rest',
      );
      const decrypted = Buffer.from(
        harness.realVault.decrypt(
          {
            ciphertext: screenshotCiphertext,
            nonce: screenshotNonce,
            authTag: screenshotAuthTag,
            keyVersion: screenshotKeyVersion,
          },
          {
            projectId: harness.projectId,
            secretId: id,
            purpose: 'candidate_screenshot',
          },
        ),
        'base64',
      );
      assert.ok(
        decrypted.equals(originalPng),
        'decrypted screenshot bytes must match original PNG exactly',
      );
    }
  }

  // Verify verdict UPDATE parameters.
  assert.equal(harness.updates.length, 1);
  const [
    updVerificationId,
    outcome,
    resultParam,
    candidateSha,
    updProjectId,
    workerId,
    fencingToken,
  ] = harness.updates[0];
  assert.equal(updVerificationId, harness.verificationId);
  assert.equal(outcome, 'passed');
  assert.equal(typeof resultParam, 'string');
  const parsedResult = JSON.parse(resultParam);
  assert.equal(parsedResult.fullyVerified, true);
  assert.equal(parsedResult.reasonCode, null);
  assert.equal(parsedResult.observedSteps, 11);
  assert.equal(parsedResult.verifiedCriteria, 10);
  assert.equal(parsedResult.observations.length, 10);
  assert.equal(candidateSha, harness.candidateSha);
  assert.equal(updProjectId, harness.projectId);
  assert.equal(workerId, 'worker-unit-1');
  assert.equal(fencingToken, '2');

  t.diagnostic(
    `CandidateVerifier persist tx duration for 10x512KiB screenshots + 11x~180KiB snapshots: ${stats.persistTxDurationMs.toFixed(2)}ms`,
  );
  // With all crypto/hashing/JSON work moved outside, the persist tx callback itself does zero CPU work.
  assert.ok(
    stats.persistTxDurationMs < 25,
    `expected persist tx callback without CPU work to finish in <25ms, took ${stats.persistTxDurationMs.toFixed(2)}ms`,
  );
});

test('CandidateVerifier failed criterion precomputes partial evidence outside db.worker and persists failed outcome', async () => {
  const harness = createHarness({
    assertCount: 3,
    expectedUrl: `${ORIGIN}/different-page`,
    screenshotBytes: 64 * 1024,
  });

  const handled = await harness.verifier.once(harness.projectId);
  assert.equal(handled, true);

  const stats = harness.stats();
  assert.equal(stats.encryptCalls, 1);
  assert.equal(stats.encryptCallsInsideTx, 0);
  assert.equal(harness.insertedEvidence.length, 2); // navigate + failed assert
  assert.equal(harness.updates.length, 1);
  assert.equal(harness.updates[0][1], 'failed');
  const parsedResult = JSON.parse(harness.updates[0][2]);
  assert.equal(parsedResult.fullyVerified, false);
  assert.equal(parsedResult.reasonCode, 'CRITERION_FAILED');
});

test('CandidateVerifier aborts before opening persist db.worker transaction if vault.encrypt throws', async () => {
  const harness = createHarness({
    assertCount: 2,
    screenshotBytes: 32 * 1024,
    failVaultAtCall: 2,
  });

  await assert.rejects(
    () => harness.verifier.once(harness.projectId),
    /SIMULATED_VAULT_FAILURE/,
  );

  const stats = harness.stats();
  assert.equal(stats.encryptCalls, 2);
  assert.equal(stats.encryptCallsInsideTx, 0);
  assert.equal(
    stats.workerTxCount,
    1,
    'persist db.worker transaction must not even open if precomputation fails',
  );
  assert.equal(harness.insertedEvidence.length, 0);
  assert.equal(harness.updates.length, 0);
});
