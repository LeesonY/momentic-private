// Offline verification for Zentao integration & release comparison helpers,
// MockApiClient Zentao endpoints (permissions, optimistic locking, 422/409
// validations, PNG screenshot preview blob), and mockReport retest fixtures.
// Pure Node test: no browser, no network, no PostgreSQL.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import {
  computeReleaseComparison,
  retestOutcomeLabel,
  shouldShowReleaseComparison,
  zentaoBadgeText,
  zentaoStatusLabel,
} from '../src/components/session/findingLabels.ts';
import {
  LEGACY_MOCK_PROJECT_ID,
  MOCK_PROJECT_ID,
  MOCK_RECURRENCE_FINDING_ID,
  MOCK_RETEST_NOT_RUN_FINDING_ID,
  mockCurrentUser,
  mockFindings,
  mockOperatorUser,
  mockReport,
  mockViewerUser,
} from '../src/mocks/data.ts';
import { MockApiClient } from '../src/mocks/mockClient.ts';

function sampleFinding(overrides = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    runId: '00000000-0000-4000-8000-000000000201',
    caseIds: [],
    kind: 'functional',
    status: 'confirmed',
    title: '示例问题',
    severity: 'high',
    expected: '期望表现',
    actual: '实际表现',
    expectedSource: 'user_spec',
    reproSteps: ['打开页面'],
    evidenceRefs: [],
    reproductionRef: null,
    triageDisposition: 'open',
    version: 1,
    ...overrides,
  };
}

function sampleExternalIssue(overrides = {}) {
  return {
    system: 'zentao',
    id: '1024',
    url: 'http://zentao.example.invalid/zentao/bug-view-1024.html',
    status: 'active',
    resolution: null,
    submittedAt: '2026-10-02T08:05:00.000Z',
    syncedAt: '2026-10-02T08:10:00.000Z',
    ...overrides,
  };
}

test('zentaoStatusLabel and zentaoBadgeText format standard, custom, and null statuses', () => {
  assert.equal(zentaoStatusLabel('active'), '激活');
  assert.equal(zentaoStatusLabel('resolved'), '已解决');
  assert.equal(zentaoStatusLabel('closed'), '已关闭');
  assert.equal(zentaoStatusLabel('reopened_custom'), 'reopened_custom');
  assert.equal(zentaoStatusLabel(null), '');
  assert.equal(zentaoStatusLabel(undefined), '');
  assert.equal(zentaoStatusLabel(''), '');

  assert.equal(
    zentaoBadgeText(sampleExternalIssue({ status: 'active' })),
    '禅道 #1024 · 激活',
  );
  assert.equal(
    zentaoBadgeText(sampleExternalIssue({ status: 'resolved' })),
    '禅道 #1024 · 已解决',
  );
  assert.equal(
    zentaoBadgeText(sampleExternalIssue({ status: 'closed' })),
    '禅道 #1024 · 已关闭',
  );
  assert.equal(
    zentaoBadgeText(sampleExternalIssue({ status: 'verifying' })),
    '禅道 #1024 · verifying',
  );
  assert.equal(
    zentaoBadgeText(sampleExternalIssue({ status: null })),
    '禅道 #1024',
  );
});

test('retestOutcomeLabel, shouldShowReleaseComparison, and computeReleaseComparison handle duplicates and outcomes', () => {
  assert.deepEqual(retestOutcomeLabel, {
    fixed: '已修复',
    recurred: '又出现',
    inconclusive: '没有结论',
    pending: '未出结果',
    not_run: '没复测',
  });

  const newOnly = [
    sampleFinding({ id: 'f-new-1' }),
    sampleFinding({ id: 'f-new-2' }),
  ];
  assert.equal(shouldShowReleaseComparison(newOnly, []), false);
  assert.equal(shouldShowReleaseComparison(newOnly, null), false);
  assert.equal(shouldShowReleaseComparison(newOnly, undefined), false);

  assert.equal(
    shouldShowReleaseComparison(
      [],
      [
        {
          findingId: '00000000-0000-4000-8000-000000000301',
          title: '历史问题',
          caseId: null,
          outcome: 'fixed',
        },
      ],
    ),
    true,
  );
  assert.equal(
    shouldShowReleaseComparison(
      [sampleFinding({ id: 'f-known', knownFindingId: 'f-old-1' })],
      [],
    ),
    true,
  );
  assert.equal(
    shouldShowReleaseComparison(
      [sampleFinding({ id: 'f-rec', recurrenceOf: 'f-old-2' })],
      [],
    ),
    true,
  );

  const findingsWithDuplicates = [
    sampleFinding({ id: 'f-new-1' }),
    sampleFinding({ id: 'f-new-2' }),
    // Merged duplicate of new finding -> must NOT count in newIssues
    sampleFinding({
      id: 'f-new-dup',
      triageDisposition: 'duplicate',
      duplicateOf: 'f-new-1',
    }),
    sampleFinding({ id: 'f-known-1', knownFindingId: 'old-1' }),
    // Merged duplicate carrying knownFindingId -> must NOT count in knownIssues
    sampleFinding({
      id: 'f-known-dup',
      knownFindingId: 'old-1',
      duplicateOf: 'f-known-1',
    }),
    sampleFinding({ id: 'f-rec-1', recurrenceOf: 'old-2' }),
    // Both recurrenceOf and knownFindingId -> counts as recurredIssues, not knownIssues
    sampleFinding({
      id: 'f-rec-both',
      recurrenceOf: 'old-3',
      knownFindingId: 'old-3',
    }),
    // Merged duplicate carrying recurrenceOf -> must NOT count in recurredIssues
    sampleFinding({
      id: 'f-rec-dup',
      recurrenceOf: 'old-2',
      triageDisposition: 'duplicate',
      duplicateOf: 'f-rec-1',
    }),
  ];

  const retests = [
    {
      findingId: '00000000-0000-4000-8000-000000000301',
      title: '已修复项 1',
      caseId: null,
      outcome: 'fixed',
    },
    {
      findingId: '00000000-0000-4000-8000-000000000302',
      title: '已修复项 2',
      caseId: null,
      outcome: 'fixed',
    },
    {
      findingId: '00000000-0000-4000-8000-000000000303',
      title: '复发项',
      caseId: null,
      outcome: 'recurred',
      recurrenceFindingId: '00000000-0000-4000-8000-000000000401',
    },
    {
      findingId: '00000000-0000-4000-8000-000000000304',
      title: '待出结果项 1',
      caseId: null,
      outcome: 'pending',
    },
    {
      findingId: '00000000-0000-4000-8000-000000000305',
      title: '待出结果项 2',
      caseId: null,
      outcome: 'pending',
    },
    {
      findingId: '00000000-0000-4000-8000-000000000306',
      title: '无结论项',
      caseId: null,
      outcome: 'inconclusive',
    },
    {
      findingId: '00000000-0000-4000-8000-000000000307',
      title: '未复测项',
      caseId: null,
      outcome: 'not_run',
    },
  ];

  assert.deepEqual(computeReleaseComparison(findingsWithDuplicates, retests), {
    newIssues: 2,
    knownIssues: 1,
    recurredIssues: 2,
    retestFixed: 2,
    retestInconclusive: 3,
    retestNotRun: 1,
  });
});

test('MockApiClient Zentao settings enforce 403 owner check, 422 completeness, 409 version lock, and password secrecy', async () => {
  const client = new MockApiClient();
  const project = await client.createProject({ name: '禅道单测独立项目' });

  const initial = await client.getZentaoSettings(project.id);
  assert.equal(initial.version, 0);
  assert.equal(initial.enabled, false);
  assert.equal(initial.hasPassword, false);
  assert.equal(initial.openedBuild, 'trunk');
  assert.equal('password' in initial, false);

  const unconfiguredCheck = await client.checkZentao(project.id);
  assert.equal(unconfiguredCheck.ok, false);
  assert.equal(unconfiguredCheck.account, null);
  assert.equal(unconfiguredCheck.productName, null);
  assert.match(unconfiguredCheck.message, /禅道/);

  // 422 when enabling without required fields
  await assert.rejects(
    client.updateZentaoSettings(project.id, {
      expectedVersion: 0,
      enabled: true,
    }),
    (err) =>
      err.status === 422 &&
      err.code === 'VALIDATION_ERROR' &&
      /地址|账号|密码|产品/.test(err.message),
  );

  // 422 when enabling with baseUrl/account/productId but no saved or provided password
  await assert.rejects(
    client.updateZentaoSettings(project.id, {
      expectedVersion: 0,
      enabled: true,
      baseUrl: 'http://zentao.example.invalid/zentao',
      account: 'qa_tester',
      productId: 5,
    }),
    (err) =>
      err.status === 422 &&
      err.code === 'VALIDATION_ERROR' &&
      /密码/.test(err.message),
  );

  // 403 FORBIDDEN for operator and viewer
  for (const nonOwner of [mockOperatorUser, mockViewerUser]) {
    client.setMockActor(nonOwner);
    await assert.rejects(
      client.updateZentaoSettings(project.id, {
        expectedVersion: 0,
        enabled: false,
        openedBuild: 'v1.0',
      }),
      (err) =>
        err.status === 403 &&
        err.code === 'FORBIDDEN' &&
        /所有者/.test(err.message),
    );
  }

  // Owner/admin succeeds and sets hasPassword without exposing password
  client.setMockActor(mockCurrentUser);
  const saved = await client.updateZentaoSettings(project.id, {
    expectedVersion: 0,
    enabled: true,
    baseUrl: 'http://zentao.example.invalid/zentao/',
    account: 'qa_tester',
    password: 'super-secret-password',
    productId: 5,
    moduleId: 12,
    openedBuild: 'v2.0',
    developerAccount: 'dev_zhang',
    productOwnerAccount: 'pm_li',
  });
  assert.equal(saved.version, 1);
  assert.equal(saved.enabled, true);
  assert.equal(saved.baseUrl, 'http://zentao.example.invalid/zentao');
  assert.equal(saved.account, 'qa_tester');
  assert.equal(saved.hasPassword, true);
  assert.equal(saved.productId, 5);
  assert.equal(saved.moduleId, 12);
  assert.equal(saved.openedBuild, 'v2.0');
  assert.equal(saved.developerAccount, 'dev_zhang');
  assert.equal(saved.productOwnerAccount, 'pm_li');
  assert.equal('password' in saved, false);
  assert.equal(JSON.stringify(saved).includes('super-secret-password'), false);

  // Leaving password omitted preserves hasPassword === true and increments version
  const updatedWithoutPw = await client.updateZentaoSettings(project.id, {
    expectedVersion: 1,
    openedBuild: 'v2.1',
    moduleId: null,
  });
  assert.equal(updatedWithoutPw.version, 2);
  assert.equal(updatedWithoutPw.hasPassword, true);
  assert.equal(updatedWithoutPw.openedBuild, 'v2.1');
  assert.equal(updatedWithoutPw.moduleId, null);

  // 409 VERSION_CONFLICT on stale expectedVersion
  await assert.rejects(
    client.updateZentaoSettings(project.id, {
      expectedVersion: 1,
      openedBuild: 'v2.2',
    }),
    (err) =>
      err.status === 409 &&
      err.code === 'VERSION_CONFLICT' &&
      /刷新/.test(err.message),
  );

  // checkZentao returns ok=true when properly configured
  const okCheck = await client.checkZentao(project.id);
  assert.equal(okCheck.ok, true);
  assert.equal(okCheck.account, 'qa_tester');
  assert.ok(okCheck.productName);
  assert.match(okCheck.message, /已连接禅道/);
});

test('MockApiClient draftZentaoBug, downloadArtifact PNG, submitZentaoBug, and syncZentaoIssues work offline', async () => {
  const client = new MockApiClient();

  // Default mock project supports both MOCK_PROJECT_ID and LEGACY_MOCK_PROJECT_ID
  const defaultSettings = await client.getZentaoSettings(
    LEGACY_MOCK_PROJECT_ID,
  );
  assert.equal(defaultSettings.projectId, MOCK_PROJECT_ID);
  assert.equal(defaultSettings.enabled, true);

  // One finding already has externalIssue; another does not
  const linkedFinding = mockFindings.find((f) => Boolean(f.externalIssue));
  const unlinkedFinding = mockFindings.find(
    (f) => !f.externalIssue && f.triageDisposition !== 'duplicate',
  );
  assert.ok(linkedFinding);
  assert.ok(unlinkedFinding);
  parseContract('ExternalIssue', linkedFinding.externalIssue);

  // draftZentaoBug rejects with 409 on already-submitted finding
  await assert.rejects(
    client.draftZentaoBug(linkedFinding.id),
    (err) => err.status === 409 && /已经提交到禅道/.test(err.message),
  );

  // draftZentaoBug on UUID finding passes strict ZentaoBugPreview contract and includes screenshot
  const previewUuid = await client.draftZentaoBug(MOCK_RECURRENCE_FINDING_ID);
  parseContract('ZentaoBugPreview', previewUuid);
  assert.equal(previewUuid.routing, 'developer');
  assert.equal(previewUuid.draft.assignedTo, 'dev_lead');
  assert.equal(previewUuid.attachments.length, 1);
  assert.deepEqual(previewUuid.draft.attachmentIds, [
    previewUuid.attachments[0].artifactId,
  ]);

  // downloadArtifact returns a valid 1x1 PNG Blob for thumbnail previews
  const blob = await client.downloadArtifact(
    previewUuid.attachments[0].artifactId,
  );
  assert.equal(blob.type, 'image/png');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual(
    [...bytes.slice(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  );

  // Product routing for inferred expectation
  const productPreview = await client.draftZentaoBug(
    MOCK_RETEST_NOT_RUN_FINDING_ID,
  );
  assert.equal(productPreview.routing, 'product');
  assert.equal(productPreview.draft.type, 'designdefect');
  assert.equal(productPreview.draft.assignedTo, 'pm_owner');

  // Draft + submit on unlinked finding ('find_mock_02_dead_link')
  const preview = await client.draftZentaoBug('find_mock_02_dead_link');
  assert.equal(preview.attachments.length, 1);

  // Stale expectedVersion on submit rejects with 409
  await assert.rejects(
    client.submitZentaoBug('find_mock_02_dead_link', {
      expectedVersion: preview.expectedVersion + 99,
      draft: preview.draft,
    }),
    (err) => err.status === 409 && err.code === 'VERSION_CONFLICT',
  );

  const submitted = await client.submitZentaoBug('find_mock_02_dead_link', {
    expectedVersion: preview.expectedVersion,
    draft: {
      ...preview.draft,
      title: '【离线提单确认】页脚帮助文档 404 断链',
    },
  });
  assert.equal(submitted.version, preview.expectedVersion + 1);
  assert.ok(submitted.externalIssue);
  assert.equal(submitted.externalIssue.system, 'zentao');
  assert.equal(submitted.externalIssue.status, 'active');
  assert.match(submitted.externalIssue.url, /bug-view-\d+\.html$/);

  // Duplicate submit rejects with 409
  await assert.rejects(
    client.submitZentaoBug('find_mock_02_dead_link', {
      expectedVersion: submitted.version,
      draft: preview.draft,
    }),
    (err) => err.status === 409 && /已经提交到禅道/.test(err.message),
  );

  // syncZentaoIssues checks both linked findings when enabled
  const syncRes = await client.syncZentaoIssues(MOCK_PROJECT_ID);
  assert.deepEqual(syncRes, { checked: 2, updated: 0, failed: 0 });
  const refreshed = await client.getFinding('find_mock_02_dead_link');
  assert.ok(refreshed.externalIssue?.syncedAt);

  // Disabling Zentao makes syncZentaoIssues and draftZentaoBug reject with 409
  const currentSettings = await client.getZentaoSettings(MOCK_PROJECT_ID);
  await client.updateZentaoSettings(MOCK_PROJECT_ID, {
    expectedVersion: currentSettings.version,
    enabled: false,
  });
  await assert.rejects(
    client.syncZentaoIssues(MOCK_PROJECT_ID),
    (err) => err.status === 409 && /启用禅道/.test(err.message),
  );
  await assert.rejects(
    client.draftZentaoBug(MOCK_RECURRENCE_FINDING_ID),
    (err) => err.status === 409 && /启用禅道/.test(err.message),
  );
});

test('mockReport.session.retests are contract-valid, resolvable via getFinding, and match comparison stats', async () => {
  const client = new MockApiClient();
  const report = await client.getReport('run_mock_001_completed');
  const retests = report.session?.retests ?? [];
  assert.equal(retests.length, 4);
  assert.deepEqual(
    retests.map((r) => r.outcome),
    ['fixed', 'recurred', 'inconclusive', 'not_run'],
  );

  for (const item of retests) {
    parseContract('SessionRetest', item);
    const original = await client.getFinding(item.findingId);
    assert.equal(original.id, item.findingId);
    if (item.recurrenceFindingId) {
      const recurred = await client.getFinding(item.recurrenceFindingId);
      assert.equal(recurred.id, item.recurrenceFindingId);
      assert.equal(recurred.recurrenceOf, item.findingId);
    }
  }

  assert.equal(
    shouldShowReleaseComparison(
      mockReport.findings,
      mockReport.session?.retests,
    ),
    true,
  );
  assert.deepEqual(
    computeReleaseComparison(mockReport.findings, mockReport.session?.retests),
    {
      newIssues: 3,
      knownIssues: 0,
      recurredIssues: 1,
      retestFixed: 1,
      retestInconclusive: 1,
      retestNotRun: 1,
    },
  );
});
