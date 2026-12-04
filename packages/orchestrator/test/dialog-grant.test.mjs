// Confirming a native dialog is a submission: the grant refuses it outside an
// approved write scope, whatever the clicked button says. Pure Node.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { parseContract } from '@localqa/contracts';
import { hashPayload } from '@localqa/storage';
import { evaluateTargetGrant } from '../dist/action-grant.js';

const node = (overrides = {}) => ({
  nodeId: 'expand',
  frameId: 'main',
  role: 'button',
  inputType: 'button',
  sensitive: false,
  name: '展开全部明细',
  text: '展开全部明细',
  visible: true,
  enabled: true,
  bounds: { left: 0, top: 0, width: 100, height: 30 },
  ...overrides,
});

const snapshot = parseContract('BrowserSnapshot', {
  snapshotId: randomUUID(),
  pageId: randomUUID(),
  frameIds: ['main'],
  displayUrl: 'https://fixture.test/orders/list',
  title: 'Orders',
  responseStatus: 200,
  capturedAt: new Date().toISOString(),
  stateVersion: 1,
  viewport: { width: 800, height: 600 },
  nodes: [node(), node({ nodeId: 'menu', name: '更多操作', text: '更多操作' })],
  screenshotRef: null,
  networkSummary: [],
  consoleSummary: [],
  truncated: false,
  redacted: true,
});

const target = (nodeId) => ({
  snapshotId: snapshot.snapshotId,
  pageId: snapshot.pageId,
  nodeId,
  frameId: 'main',
});

const grant = (call, actionPolicy = 'non_submitting', writeScope = []) =>
  evaluateTargetGrant({
    target: call.args.target,
    owned: snapshot,
    latestResultHash: hashPayload({
      status: 'succeeded',
      snapshot,
      evidence: [],
    }),
    call,
    signedOutCase: false,
    actionPolicy,
    writeScope,
  });

test('asking to accept a dialog never changes the grant (the browser dismisses it outside scope)', () => {
  const click = (onDialog) => ({
    name: 'click',
    args: { target: target('expand'), ...(onDialog ? { onDialog } : {}) },
  });
  assert.equal(grant(click()).denial, null);
  assert.equal(grant(click('dismiss')).denial, null);
  assert.equal(grant(click('accept')).denial, null);
  assert.equal(
    grant(click('accept'), 'approved_workflows', ['https://fixture.test/other'])
      .denial,
    null,
  );
  assert.equal(
    grant(click('accept'), 'approved_workflows', [
      'https://fixture.test/orders',
    ]).denial,
    null,
  );
  const press = {
    name: 'press',
    args: { target: target('expand'), key: 'Enter', onDialog: 'accept' },
  };
  assert.equal(grant(press).denial, null);
  // The button's own rule still applies.
  const del = parseContract('BrowserSnapshot', {
    ...snapshot,
    snapshotId: randomUUID(),
    nodes: [node({ nodeId: 'del', name: '删除记录', text: '删除记录' })],
  });
  assert.equal(
    evaluateTargetGrant({
      target: { ...target('del'), snapshotId: del.snapshotId },
      owned: del,
      latestResultHash: hashPayload({
        status: 'succeeded',
        snapshot: del,
        evidence: [],
      }),
      call: {
        name: 'click',
        args: {
          target: { ...target('del'), snapshotId: del.snapshotId },
          onDialog: 'accept',
        },
      },
      signedOutCase: false,
      actionPolicy: 'non_submitting',
      writeScope: [],
    }).denial,
    'OUT_OF_SCOPE_MUTATION',
  );
});

test('hovering a password box types nothing, so it is granted', () => {
  const password = {
    ...snapshot,
    snapshotId: randomUUID(),
    nodes: [
      node({
        nodeId: 'pw',
        role: 'password',
        inputType: 'password',
        sensitive: true,
        name: '密码',
        text: '[redacted]',
      }),
    ],
  };
  const decide = (name) =>
    evaluateTargetGrant({
      target: { ...target('pw'), snapshotId: password.snapshotId },
      owned: password,
      latestResultHash: hashPayload({
        status: 'succeeded',
        snapshot: password,
        evidence: [],
      }),
      call: {
        name,
        args: {
          target: { ...target('pw'), snapshotId: password.snapshotId },
          ...(name === 'type_text' ? { text: 'x' } : {}),
        },
      },
      signedOutCase: false,
      actionPolicy: 'non_submitting',
      writeScope: [],
    }).denial;
  assert.equal(decide('hover'), null);
  assert.equal(decide('type_text'), 'SENSITIVE_INPUT_FORBIDDEN');
});

test('hover is granted like any other target action', () => {
  assert.equal(
    grant({ name: 'hover', args: { target: target('menu') } }).denial,
    null,
  );
  assert.equal(
    grant({ name: 'hover', args: { target: target('missing') } }).denial,
    'TARGET_NOT_FOUND',
  );
});
