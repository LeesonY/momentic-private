// Offline verification for Batch 3 features in MockApiClient & mock fixtures:
// 1. Single-finding retest (retestFinding + listFindingRetests newest-first)
// 2. Group-bot notification settings (HTTPS + 4-domain allowlist, completeness,
//    secret clearing, 403 non-owner, 409 version lock, testNotification)
// 3. API keys (coding-agent 6-scope preset, one-time token secrecy, revokeApiKey)
// 4. Review queue triage state transitions, PNG evidence blobs, and undo
// Pure Node test: no browser, no network, no PostgreSQL.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import {
  LEGACY_MOCK_PROJECT_ID,
  MOCK_PROJECT_ID,
  MOCK_QUEUE_EXTRA_FINDING_ID,
  MOCK_RECURRENCE_FINDING_ID,
  MOCK_RETEST_FIXED_FINDING_ID,
  MOCK_RETEST_RECURRED_ORIGIN_ID,
  mockCurrentUser,
  mockOperatorUser,
  mockViewerUser,
} from '../src/mocks/data.ts';
import { MockApiClient } from '../src/mocks/mockClient.ts';

const CODING_AGENT_SCOPES = [
  'runs:create',
  'runs:read',
  'reports:read',
  'runs:cancel',
  'findings:read',
  'runs:respond',
];

test('listFindingRetests returns newest-first contract-valid records and retestFinding creates a running retest Run', async () => {
  const client = new MockApiClient();

  // Seeded retests on find_mock_01_calc_error are newest-first and contract-valid
  const initialPage = await client.listFindingRetests(
    'find_mock_01_calc_error',
  );
  parseContract('FindingRetestPage', initialPage);
  assert.equal(initialPage.items.length, 2);
  assert.ok(initialPage.items[0].createdAt > initialPage.items[1].createdAt);
  assert.equal(initialPage.items[0].outcome, 'pending');
  assert.equal(initialPage.items[1].outcome, 'recurred');
  assert.equal(
    initialPage.items[1].recurrenceFindingId,
    MOCK_RECURRENCE_FINDING_ID,
  );

  // Seeded fixed & recurred historical findings also expose valid retest records
  const fixedRetests = await client.listFindingRetests(
    MOCK_RETEST_FIXED_FINDING_ID,
  );
  parseContract('FindingRetestPage', fixedRetests);
  assert.equal(fixedRetests.items[0]?.outcome, 'fixed');

  const recurredRetests = await client.listFindingRetests(
    MOCK_RETEST_RECURRED_ORIGIN_ID,
  );
  parseContract('FindingRetestPage', recurredRetests);
  assert.equal(recurredRetests.items[0]?.outcome, 'recurred');
  assert.equal(
    recurredRetests.items[0]?.recurrenceFindingId,
    MOCK_RECURRENCE_FINDING_ID,
  );

  // Every seeded retest runId resolves via getRun
  for (const item of initialPage.items) {
    const run = await client.getRun(item.runId);
    assert.equal(run.id, item.runId);
  }

  // Viewer cannot trigger retestFinding (403 FORBIDDEN)
  client.setMockActor(mockViewerUser);
  await assert.rejects(
    client.retestFinding('find_mock_02_dead_link'),
    (err) => err.status === 403 && err.code === 'FORBIDDEN',
  );

  // Unknown finding rejects with 404 NOT_FOUND
  client.setMockActor(mockCurrentUser);
  await assert.rejects(
    client.retestFinding('find_nonexistent_999'),
    (err) => err.status === 404 && err.code === 'NOT_FOUND',
  );
  await assert.rejects(
    client.listFindingRetests('find_nonexistent_999'),
    (err) => err.status === 404 && err.code === 'NOT_FOUND',
  );

  // Operator or owner triggers retestFinding -> creates new running Run & prepends pending retest
  client.setMockActor(mockOperatorUser);
  const beforeMs = Date.now();
  const retestRun = await client.retestFinding('find_mock_01_calc_error');
  assert.equal(retestRun.status, 'running');
  assert.equal(retestRun.creatorId, mockOperatorUser.id);
  assert.ok(Date.parse(retestRun.createdAt) >= beforeMs - 10);
  assert.deepEqual(retestRun.effectiveConfig.retestFindingIds, [
    'find_mock_01_calc_error',
  ]);
  assert.equal(retestRun.effectiveConfig.taskIntent, 'reproduce');

  const afterPage = await client.listFindingRetests('find_mock_01_calc_error');
  parseContract('FindingRetestPage', afterPage);
  assert.equal(afterPage.items.length, initialPage.items.length + 1);
  assert.equal(afterPage.items[0].runId, retestRun.id);
  assert.equal(afterPage.items[0].outcome, 'pending');
  assert.equal(afterPage.items[0].runStatus, 'running');
  assert.ok(afterPage.items[0].createdAt >= afterPage.items[1].createdAt);

  // Cancelling the retest run updates runStatus reflected in listFindingRetests
  await client.cancelRun(retestRun.id);
  const afterCancel = await client.listFindingRetests(
    'find_mock_01_calc_error',
  );
  assert.equal(afterCancel.items[0].runStatus, 'cancelled');
});

test('NotificationSettings enforces HTTPS + 4-domain allowlist, completeness, secret clearing, 403 non-owner, and 409 version lock', async () => {
  const client = new MockApiClient();

  // Default mock project has seeded Feishu bot settings and passes testNotification
  const seeded = await client.getNotificationSettings(LEGACY_MOCK_PROJECT_ID);
  parseContract('NotificationSettings', seeded);
  assert.equal(seeded.projectId, MOCK_PROJECT_ID);
  assert.equal(seeded.enabled, true);
  assert.equal(seeded.channel, 'feishu');
  assert.equal(seeded.hasWebhook, true);
  assert.equal(seeded.hasSecret, true);
  assert.equal('webhookUrl' in seeded, false);
  assert.equal('secret' in seeded, false);

  const seededTest = await client.testNotification(MOCK_PROJECT_ID);
  parseContract('NotificationTestResult', seededTest);
  assert.equal(seededTest.ok, true);
  assert.match(seededTest.message, /飞书/);

  // Create isolated fresh project starting at version 0
  const project = await client.createProject({ name: '群机器人提醒单测项目' });
  const initial = await client.getNotificationSettings(project.id);
  parseContract('NotificationSettings', initial);
  assert.equal(initial.version, 0);
  assert.equal(initial.enabled, false);
  assert.equal(initial.channel, null);
  assert.equal(initial.hasWebhook, false);
  assert.equal(initial.hasSecret, false);

  const unconfiguredTest = await client.testNotification(project.id);
  assert.equal(unconfiguredTest.ok, false);
  assert.match(unconfiguredTest.message, /渠道|机器人地址/);

  // 422 when enabling without channel or webhook
  await assert.rejects(
    client.updateNotificationSettings(project.id, {
      expectedVersion: 0,
      enabled: true,
    }),
    (err) =>
      err.status === 422 &&
      err.code === 'VALIDATION_ERROR' &&
      /渠道|机器人地址/.test(err.message),
  );
  await assert.rejects(
    client.updateNotificationSettings(project.id, {
      expectedVersion: 0,
      enabled: true,
      channel: 'wecom',
    }),
    (err) =>
      err.status === 422 &&
      err.code === 'VALIDATION_ERROR' &&
      /渠道|机器人地址/.test(err.message),
  );

  // 422 on non-HTTPS or disallowed domains or channel mismatch
  for (const [channel, badUrl] of [
    ['wecom', 'http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k1'],
    ['wecom', 'https://evil.example.com/webhook'],
    ['wecom', 'https://oapi.dingtalk.com/robot/send?access_token=t1'],
    ['dingtalk', 'https://user:pass@oapi.dingtalk.com/robot/send'],
    ['feishu', 'not-a-valid-url'],
  ]) {
    await assert.rejects(
      client.updateNotificationSettings(project.id, {
        expectedVersion: 0,
        enabled: true,
        channel,
        webhookUrl: badUrl,
      }),
      (err) =>
        err.status === 422 &&
        err.code === 'VALIDATION_ERROR' &&
        /https|机器人|格式/.test(err.message),
    );
  }

  // 403 FORBIDDEN for operator and viewer on updateNotificationSettings
  for (const nonOwner of [mockOperatorUser, mockViewerUser]) {
    client.setMockActor(nonOwner);
    await assert.rejects(
      client.updateNotificationSettings(project.id, {
        expectedVersion: 0,
        notifyFinished: false,
      }),
      (err) =>
        err.status === 403 &&
        err.code === 'FORBIDDEN' &&
        /所有者/.test(err.message),
    );
  }
  await assert.rejects(
    client.testNotification(project.id),
    (err) => err.status === 403 && err.code === 'FORBIDDEN',
  );

  // Owner configures all 4 allowed domains across channels & tests secret lifecycle
  client.setMockActor(mockCurrentUser);
  const rawWebhookSecret =
    'https://oapi.dingtalk.com/robot/send?access_token=SUPER_SECRET_WEBHOOK_1';
  const rawSignSecret = 'SEC_SUPER_SECRET_SIGN_KEY_999';

  const v1 = await client.updateNotificationSettings(project.id, {
    expectedVersion: 0,
    enabled: true,
    channel: 'dingtalk',
    webhookUrl: rawWebhookSecret,
    secret: rawSignSecret,
    notifyFinished: true,
    notifyQuestions: false,
  });
  assert.equal(v1.version, 1);
  assert.equal(v1.enabled, true);
  assert.equal(v1.channel, 'dingtalk');
  assert.equal(v1.hasWebhook, true);
  assert.equal(v1.hasSecret, true);
  assert.equal(v1.notifyFinished, true);
  assert.equal(v1.notifyQuestions, false);

  // Write-only secrets must NEVER leak in response or serialized client state
  const serializedClient = JSON.stringify(client);
  assert.equal(serializedClient.includes('SUPER_SECRET_WEBHOOK_1'), false);
  assert.equal(serializedClient.includes(rawSignSecret), false);

  // Omitting secret & webhookUrl keeps hasWebhook=true and hasSecret=true
  const v2 = await client.updateNotificationSettings(project.id, {
    expectedVersion: 1,
    notifyQuestions: true,
  });
  assert.equal(v2.version, 2);
  assert.equal(v2.hasWebhook, true);
  assert.equal(v2.hasSecret, true);
  assert.equal(v2.notifyQuestions, true);

  // Passing secret: '' clears hasSecret to false while keeping hasWebhook=true
  const v3 = await client.updateNotificationSettings(project.id, {
    expectedVersion: 2,
    secret: '',
  });
  assert.equal(v3.version, 3);
  assert.equal(v3.hasSecret, false);
  assert.equal(v3.hasWebhook, true);

  // Verify remaining 3 allowed domains (qyapi.weixin.qq.com, open.feishu.cn, open.larksuite.com)
  const v4 = await client.updateNotificationSettings(project.id, {
    expectedVersion: 3,
    channel: 'wecom',
    webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=wecom1',
  });
  assert.equal(v4.channel, 'wecom');

  const v5 = await client.updateNotificationSettings(project.id, {
    expectedVersion: 4,
    channel: 'feishu',
    webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/feishu1',
  });
  assert.equal(v5.channel, 'feishu');

  const v6 = await client.updateNotificationSettings(project.id, {
    expectedVersion: 5,
    channel: 'feishu',
    webhookUrl: 'https://open.larksuite.com/open-apis/bot/v2/hook/lark1',
  });
  assert.equal(v6.version, 6);

  // 409 VERSION_CONFLICT on stale expectedVersion
  await assert.rejects(
    client.updateNotificationSettings(project.id, {
      expectedVersion: 4,
      enabled: false,
    }),
    (err) =>
      err.status === 409 &&
      err.code === 'VERSION_CONFLICT' &&
      /刷新/.test(err.message),
  );

  const okTest = await client.testNotification(project.id);
  assert.equal(okTest.ok, true);
  assert.match(okTest.message, /飞书/);
});

test('API keys support 6-scope coding-agent preset, expose token once only, and enforce revoke permissions', async () => {
  const client = new MockApiClient();

  const initialList = await client.listApiKeys(MOCK_PROJECT_ID);
  parseContract('ApiKeyPage', initialList);
  assert.ok(initialList.items.length >= 2);
  for (const key of initialList.items) {
    assert.equal('token' in key, false);
  }

  // Viewer cannot create API keys (403 FORBIDDEN)
  client.setMockActor(mockViewerUser);
  await assert.rejects(
    client.createApiKey(MOCK_PROJECT_ID, {
      name: '越权密钥',
      scope: ['runs:read'],
    }),
    (err) => err.status === 403 && err.code === 'FORBIDDEN',
  );

  // Operator creates a 6-scope coding-agent key with future expiration
  client.setMockActor(mockOperatorUser);
  const futureIso = new Date(Date.now() + 7 * 86400_000).toISOString();
  const created = await client.createApiKey(MOCK_PROJECT_ID, {
    name: 'Codex 编码代理专用密钥',
    scope: CODING_AGENT_SCOPES,
    expiresAt: futureIso,
  });
  parseContract('ApiKeyCreated', created);
  assert.equal(created.key.name, 'Codex 编码代理专用密钥');
  assert.deepEqual(created.key.scope, CODING_AGENT_SCOPES);
  assert.equal(created.key.expiresAt, futureIso);
  assert.equal(created.key.revokedAt, null);
  assert.equal('token' in created.key, false);
  assert.match(created.token, /^lqa_mock_[A-Za-z0-9_-]{30,}$/);

  // Token must NEVER appear in listApiKeys or serialized client memory
  const afterCreate = await client.listApiKeys(MOCK_PROJECT_ID);
  assert.equal(afterCreate.items.length, initialList.items.length + 1);
  const listedKey = afterCreate.items.find((k) => k.id === created.key.id);
  assert.ok(listedKey);
  assert.equal('token' in listedKey, false);
  assert.equal(JSON.stringify(afterCreate).includes(created.token), false);
  assert.equal(JSON.stringify(client).includes(created.token), false);

  // Past expiresAt rejects with 422 VALIDATION_ERROR
  await assert.rejects(
    client.createApiKey(MOCK_PROJECT_ID, {
      name: '过期密钥',
      scope: ['runs:read'],
      expiresAt: '2020-01-01T00:00:00.000Z',
    }),
    (err) => err.status === 422 && err.code === 'VALIDATION_ERROR',
  );

  // Operator cannot revoke admin's seeded key (403), but CAN revoke their own key
  const adminSeededKey = initialList.items[0];
  await assert.rejects(
    client.revokeApiKey(adminSeededKey.id),
    (err) => err.status === 403 && err.code === 'FORBIDDEN',
  );

  const revokedOwn = await client.revokeApiKey(created.key.id);
  parseContract('ApiKey', revokedOwn);
  assert.ok(revokedOwn.revokedAt);

  const afterRevoke = await client.listApiKeys(MOCK_PROJECT_ID);
  assert.equal(
    afterRevoke.items.find((k) => k.id === created.key.id)?.revokedAt,
    revokedOwn.revokedAt,
  );
});

test('Review queue findings have PNG evidence blobs and commitTriage updates reviewState counts and undo dispositions', async () => {
  const client = new MockApiClient();

  const initialQueue = await client.listProjectFindings(MOCK_PROJECT_ID, {
    state: 'needs_review',
  });
  assert.equal(initialQueue.items.length, 4);
  assert.deepEqual(initialQueue.counts, {
    needs_review: 4,
    open: 2,
    fixed: 2,
    dismissed: 1,
  });

  // Every finding in needs_review has at least one screenshot evidenceRef backed by a PNG Blob
  for (const row of initialQueue.items) {
    assert.ok(
      row.finding.evidenceRefs.length >= 1,
      `expected evidenceRefs on ${row.finding.id}`,
    );
    const blob = await client.downloadArtifact(row.finding.evidenceRefs[0]);
    assert.equal(blob.type, 'image/png');
  }

  // Triage transitions:
  // 1) accepted -> reviewState 'open'
  const f1 = await client.getFinding('find_mock_02_dead_link');
  const prevDisp = f1.triageDisposition;
  assert.equal(prevDisp, 'open');

  const p1 = await client.previewTriage(
    f1.id,
    'accepted',
    '审核确认',
    f1.version,
  );
  const c1 = await client.commitTriage(f1.id, {
    expectedVersion: f1.version,
    disposition: p1.disposition,
    reason: p1.reason,
    confirmationToken: p1.confirmationToken,
  });
  assert.equal(c1.triageDisposition, 'accepted');
  assert.equal(c1.version, f1.version + 1);

  let pageAfterAccept = await client.listProjectFindings(MOCK_PROJECT_ID, {
    state: 'all',
  });
  assert.equal(pageAfterAccept.counts.needs_review, 3);
  assert.equal(pageAfterAccept.counts.open, 3);
  assert.equal(
    pageAfterAccept.items.find((r) => r.finding.id === f1.id)?.reviewState,
    'open',
  );

  // Stale expectedVersion rejects with 409 VERSION_CONFLICT
  await assert.rejects(
    client.commitTriage(f1.id, {
      expectedVersion: f1.version,
      disposition: 'closed',
      reason: '旧版本冲突',
      confirmationToken: 'tok_stale',
    }),
    (err) => err.status === 409 && err.code === 'VERSION_CONFLICT',
  );

  // 2) Undo (Z) back to previousDisposition ('open') restores needs_review!
  const undoPreview = await client.previewTriage(
    f1.id,
    prevDisp,
    '撤销上一次判定',
    c1.version,
  );
  const undone = await client.commitTriage(f1.id, {
    expectedVersion: c1.version,
    disposition: undoPreview.disposition,
    reason: undoPreview.reason,
    confirmationToken: undoPreview.confirmationToken,
  });
  assert.equal(undone.triageDisposition, 'open');
  assert.equal(undone.version, c1.version + 1);

  const pageAfterUndo = await client.listProjectFindings(MOCK_PROJECT_ID, {
    state: 'needs_review',
  });
  assert.equal(pageAfterUndo.counts.needs_review, 4);
  assert.equal(pageAfterUndo.counts.open, 2);

  // 3) closed -> 'fixed', cannot_reproduce & duplicate -> 'dismissed'
  const fExtra = await client.getFinding(MOCK_QUEUE_EXTRA_FINDING_ID);
  const closedF = await client.commitTriage(fExtra.id, {
    expectedVersion: fExtra.version,
    disposition: 'closed',
    reason: '已修复',
    confirmationToken: 'tok_close',
  });
  assert.equal(closedF.triageDisposition, 'closed');

  const fRec = await client.getFinding(MOCK_RECURRENCE_FINDING_ID);
  await client.commitTriage(fRec.id, {
    expectedVersion: fRec.version,
    disposition: 'cannot_reproduce',
    reason: '复现不出来',
    confirmationToken: 'tok_cnr',
  });

  const fCalc = await client.getFinding('find_mock_01_calc_error');
  await client.commitTriage(fCalc.id, {
    expectedVersion: fCalc.version,
    disposition: 'duplicate',
    reason: '标记重复',
    confirmationToken: 'tok_dup',
  });

  const finalPage = await client.listProjectFindings(MOCK_PROJECT_ID, {
    state: 'all',
  });
  assert.deepEqual(finalPage.counts, {
    needs_review: 1,
    open: 2,
    fixed: 3,
    dismissed: 3,
  });
});
