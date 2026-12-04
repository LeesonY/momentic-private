import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import { authProfileFixture } from './fixtures/auth-profile.mjs';

function signedOutFixture() {
  const fixture = authProfileFixture();
  fixture.state.cases.get(fixture.task.case_id).requiresLogin = false;
  return fixture;
}

function addButtonTarget(auth) {
  const snapshot = parseContract('BrowserSnapshot', {
    snapshotId: randomUUID(),
    pageId: randomUUID(),
    frameIds: ['main'],
    displayUrl: 'https://fixture.test/orders',
    title: 'Orders',
    responseStatus: 200,
    capturedAt: new Date().toISOString(),
    stateVersion: 1,
    viewport: { width: 800, height: 600 },
    nodes: [
      {
        nodeId: 'details',
        frameId: 'main',
        role: 'button',
        inputType: 'button',
        sensitive: false,
        name: 'Expand details',
        text: 'Expand details',
        visible: true,
        enabled: true,
        bounds: { left: 0, top: 0, width: 100, height: 30 },
      },
    ],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  });
  auth.snapshots.set(snapshot.snapshotId, snapshot);
  return {
    snapshotId: snapshot.snapshotId,
    pageId: snapshot.pageId,
    nodeId: 'details',
    frameId: 'main',
  };
}

const promptCases = [
  ['non-empty', 'synthetic prompt input'],
  ['empty', ''],
  ['omitted', undefined],
];

for (const name of ['click', 'press']) {
  for (const [label, promptText] of promptCases) {
    test(`${name} ledger redaction with ${label} promptText`, async () => {
      const { auth, coordinator, scope, proof } = signedOutFixture();
      const args = {
        target: addButtonTarget(auth),
        onDialog: 'accept',
        ...(name === 'press' ? { key: 'Enter' } : {}),
      };
      const provided = promptText !== undefined;
      const original = {
        name,
        args: { ...args, ...(provided ? { promptText } : {}) },
      };
      const input = structuredClone(original);
      const grant = await coordinator.grantAction(scope, proof, input);

      assert.deepEqual(input, original);
      assert.deepEqual(grant.call, original);
      assert.deepEqual(auth.intents.get(grant.id)?.tool_call, {
        name,
        args: { ...args, ...(provided ? { promptText: '[provided]' } : {}) },
      });
    });
  }
}

test('navigate still strips the query and fragment only in the ledger', async () => {
  const { auth, coordinator, scope, proof } = signedOutFixture();
  const original = {
    name: 'navigate',
    args: { url: 'https://fixture.test/orders?filter=recent#details' },
  };
  const input = structuredClone(original);
  const grant = await coordinator.grantAction(scope, proof, input);

  assert.deepEqual(input, original);
  assert.deepEqual(grant.call, original);
  assert.deepEqual(auth.intents.get(grant.id)?.tool_call, {
    name: 'navigate',
    args: { url: 'https://fixture.test/orders' },
  });
});
