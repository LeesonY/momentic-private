import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WaitAndRecoveryManager } from '../dist/waiter.js';

function snapshot(name, nodeId = 'main_node_1') {
  return {
    displayUrl: 'https://fixture.test/checkout',
    title: 'Checkout',
    nodes: [
      {
        frameId: 'main',
        nodeId,
        role: 'button',
        name,
        visible: true,
        enabled: true,
      },
    ],
  };
}

test('DOM settling disconnects its observer even when an action exits before settle()', async () => {
  for (const settleFirst of [false, true]) {
    const waiter = new WaitAndRecoveryManager();
    let stopped = 0;
    let disposed = 0;
    const page = {
      async evaluateHandle() {
        const probe = {
          state: () => ({ structural: 0, lastAt: 0, now: 0 }),
          stop: () => {
            stopped++;
          },
        };
        return {
          evaluate: async (fn) => fn(probe),
          dispose: async () => {
            disposed++;
          },
        };
      },
    };
    const observation = await waiter.beginDomSettle(page, {
      quietMs: 0,
      maxMs: 0,
    });
    if (settleFirst) await observation.settle();
    await observation.stop();
    await observation.stop();
    assert.equal(stopped, 1);
    assert.equal(disposed, 1);
  }
});

test('long wizard preserves changing semantic steps even if URL, count and node ID stay constant', () => {
  const waiter = new WaitAndRecoveryManager();
  const fingerprints = [];
  for (let i = 1; i <= 24; i++) {
    const fingerprint = waiter.computeFingerprint(snapshot(`Stage ${i}`));
    assert.ok(!fingerprints.includes(fingerprint));
    waiter.recordAction('click', 'main_node_1', fingerprint);
    fingerprints.push(fingerprint);
  }
  assert.equal(fingerprints.length, 24);
});

test('node ID or capture identity churn alone cannot evade loop detection', () => {
  const waiter = new WaitAndRecoveryManager();
  const first = waiter.computeFingerprint(snapshot('Submit', 'node_1'));
  const second = waiter.computeFingerprint(snapshot('Submit', 'node_2'));
  assert.equal(first, second);
  waiter.recordAction('click', 'submit', first);
  waiter.recordAction('click', 'submit', second);
  assert.throws(
    () => waiter.recordAction('click', 'submit', second),
    /REPEATED_ACTION_LIMIT/,
  );
});

test('initial navigation plus three same-page refreshes are permitted', () => {
  const waiter = new WaitAndRecoveryManager();
  const fingerprint = waiter.computeFingerprint(snapshot('Login'));
  for (let i = 0; i < 4; i++)
    assert.doesNotThrow(() =>
      waiter.recordAction(
        'navigate',
        'https://fixture.test/login',
        fingerprint,
      ),
    );
  // Navigation still has a bounded repetition guard; clicks keep their
  // original third-action refusal even after legitimate refreshes.
  for (let i = 4; i < 9; i++)
    waiter.recordAction('navigate', 'https://fixture.test/login', fingerprint);
  assert.throws(
    () =>
      waiter.recordAction(
        'navigate',
        'https://fixture.test/login',
        fingerprint,
      ),
    /REPEATED_ACTION_LIMIT/,
  );
  waiter.recordAction('click', 'submit', fingerprint);
  waiter.recordAction('click', 'submit', fingerprint);
  assert.throws(
    () => waiter.recordAction('click', 'submit', fingerprint),
    /REPEATED_ACTION_LIMIT/,
  );
});

test('a state-changing action between two clicks breaks the repeat run', () => {
  const waiter = new WaitAndRecoveryManager();
  const fingerprint = waiter.computeFingerprint(snapshot('Submit'));
  waiter.recordAction('click', 'submit', fingerprint);
  waiter.recordStateChange('type_text', 'account');
  waiter.recordAction('click', 'submit', fingerprint);
  waiter.recordStateChange('type_text', 'password');
  waiter.recordAction('click', 'submit', fingerprint);
});

test('a rejected click followed by a state change is allowed again', () => {
  const waiter = new WaitAndRecoveryManager();
  const fingerprint = waiter.computeFingerprint(snapshot('Submit'));
  waiter.recordAction('click', 'submit', fingerprint);
  waiter.recordAction('click', 'submit', fingerprint);
  assert.throws(
    () => waiter.recordAction('click', 'submit', fingerprint),
    /REPEATED_ACTION_LIMIT/,
  );
  // The rejected click never entered the history; one real state change
  // clears the consecutive run.
  waiter.recordStateChange('type_text', 'account');
  waiter.recordAction('click', 'submit', fingerprint);
});
