import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { BrowserSessionImpl, SessionRecorder } from '../dist/index.js';

function identity() {
  return { projectId: randomUUID(), runId: randomUUID(), taskId: randomUUID() };
}

function redactSnapshot(recorder, snapshot) {
  const redact = Reflect.get(
    BrowserSessionImpl.prototype,
    'redactAuthenticationSnapshot',
  );
  assert.equal(typeof redact, 'function');
  return redact.call({ recorder }, snapshot);
}

test('the snapshot authentication pass redacts registered and formatted secrets in all dialog text fields', () => {
  const recorder = new SessionRecorder(identity());
  const registered = 'Registered_Auth_Secret_37';
  const bearer = 'Bearer abc.def-123';
  const formatOnly = 'Format_Only_Secret_91';
  recorder.rememberAuthenticationValue(registered);

  const snapshot = {
    snapshotId: randomUUID(),
    pageId: randomUUID(),
    frameIds: ['main'],
    displayUrl: 'https://fixture.test/',
    title: '测试页',
    responseStatus: 200,
    capturedAt: new Date().toISOString(),
    stateVersion: 1,
    viewport: { width: 1280, height: 720 },
    nodes: [],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
    dialogs: [
      {
        type: 'prompt',
        message: `欢迎 ${registered}；${bearer}`,
        outcome: 'dismissed',
        reason: `token=${formatOnly}`,
        // The current contract does not expose this field, but the second pass
        // must protect text fields if a future snapshot includes one.
        defaultValue: `${registered}; password=${formatOnly}`,
      },
    ],
  };

  const redacted = redactSnapshot(recorder, snapshot);
  const dialog = redacted.dialogs[0];
  assert.equal(dialog.message, '欢迎 •；Bearer [redacted]');
  assert.equal(dialog.reason, 'token=[redacted]');
  assert.equal(dialog.defaultValue, '•; password=[redacted]');
  assert.doesNotMatch(JSON.stringify(redacted.dialogs), /Registered_Auth_Secret_37/);
  assert.doesNotMatch(JSON.stringify(redacted.dialogs), /Format_Only_Secret_91/);
  assert.equal(
    snapshot.dialogs[0].message,
    `欢迎 ${registered}；${bearer}`,
    'the input snapshot is not mutated',
  );
});
