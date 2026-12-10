import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { validateContract } from '@localqa/contracts';
import {
  PolicyInterceptor,
  STABLE_REASON_CODES,
  SessionRecorder,
  ToolExecutor,
  WaitAndRecoveryManager,
  captureBrowserSnapshot,
  isPreDispatchVersionConflict,
  markPreDispatchVersionConflict,
  snapshotFrameUnchanged,
  snapshotTargetUnchanged,
} from '../dist/index.js';

/**
 * Minimal in-process DOM + MutationObserver harness that executes the real
 * `newDomWitness` callback passed to `frame.evaluateHandle(...)` inside node:vm.
 */
function createDomWitnessHarness() {
  class FakeNode {
    constructor(tagName = 'DIV') {
      this.tagName = tagName;
      this.parentNode = null;
      this.children = [];
      this.isConnected = true;
    }
    appendChild(child) {
      child.parentNode = this;
      child.isConnected = this.isConnected;
      this.children.push(child);
      return child;
    }
    contains(other) {
      for (let cur = other; cur; cur = cur.parentNode) {
        if (cur === this) return true;
      }
      return false;
    }
  }

  const rootDoc = new FakeNode('#document');
  const body = rootDoc.appendChild(new FakeNode('BODY'));
  const observers = [];

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.queued = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe() {}
    takeRecords() {
      const drained = this.queued;
      this.queued = [];
      return drained;
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  const deliver = (records, { viaTakeRecords = false } = {}) => {
    for (const observer of observers) {
      if (observer.disconnected) continue;
      if (viaTakeRecords) {
        observer.queued.push(...records);
      } else {
        observer.callback(records);
      }
    }
  };

  const vmContext = createContext({
    document: rootDoc,
    window: { getComputedStyle: () => ({}) },
    MutationObserver: FakeMutationObserver,
    WeakSet,
    Set,
    Map,
    Array,
    Object,
  });

  const makeHandle = (value) => ({
    evaluate: async (fn, arg) => fn(value, arg?.__raw ?? arg),
    evaluateHandle: async (fn, arg) => makeHandle(fn(value, arg?.__raw ?? arg)),
    asElement: () => null,
    dispose: async () => {},
    __raw: value,
  });

  let callIndex = 0;
  const mainFrame = {
    url: () => 'https://fixture.test/app',
    name: () => '',
    parentFrame: () => null,
    evaluateHandle: async (fn) => {
      callIndex += 1;
      if (callIndex === 1 && String(fn).includes('MutationObserver')) {
        const witnessObj = runInContext(`(${fn.toString()})()`, vmContext);
        return makeHandle(witnessObj);
      }
      // Second call is extractNodesFromFrame
      return makeHandle({
        results: [],
        truncated: false,
        modalBlocksSubframes: false,
        byNodeId: new Map(),
      });
    },
  };

  const page = {
    url: () => 'https://fixture.test/app',
    isClosed: () => false,
    mainFrame: () => mainFrame,
    frames: () => [mainFrame],
    viewportSize: () => ({ width: 1280, height: 720 }),
    title: async () => 'Harness',
    on: () => {},
    off: () => {},
  };

  return { FakeNode, rootDoc, body, page, mainFrame, deliver, makeHandle };
}

test('newDomWitness does not saturate past 3000 unrelated DOM mutations', async () => {
  const { FakeNode, body, page, mainFrame, deliver, makeHandle } =
    createDomWitnessHarness();
  const panel = body.appendChild(new FakeNode('DIV'));
  const target = panel.appendChild(new FakeNode('BUTTON'));
  const clock = body.appendChild(new FakeNode('SPAN'));
  const chart = body.appendChild(new FakeNode('DIV'));

  const snapshot = await captureBrowserSnapshot(page, { pageId: randomUUID() });
  assert.equal(
    await snapshotFrameUnchanged(page, snapshot.snapshotId, 'main', mainFrame),
    true,
  );

  // Fire 3,500 mutations (well past the legacy 2000-record saturation cap).
  const batch = [];
  for (let i = 0; i < 1500; i++) {
    batch.push({ type: 'characterData', target: clock });
  }
  for (let i = 0; i < 1500; i++) {
    batch.push({
      type: 'attributes',
      target: chart,
      attributeName: i % 2 === 0 ? 'style' : 'class',
    });
  }
  for (let i = 0; i < 500; i++) {
    const toast = new FakeNode('DIV');
    batch.push({
      type: 'childList',
      target: body,
      addedNodes: [toast],
      removedNodes: [],
    });
  }
  deliver(batch);

  assert.equal(
    await snapshotFrameUnchanged(page, snapshot.snapshotId, 'main', mainFrame),
    false,
    'frame must report changed once mutations occur',
  );
  assert.equal(
    await snapshotTargetUnchanged(
      page,
      snapshot.snapshotId,
      'main',
      mainFrame,
      makeHandle(target),
    ),
    true,
    'unrelated mutations past 3000 must never saturate and reject an untouched target',
  );
});

test('newDomWitness ignores sibling insertion/removal and visual focus attributes while catching target move/remount', async () => {
  const { FakeNode, body, page, mainFrame, deliver, makeHandle } =
    createDomWitnessHarness();
  const wrapper = body.appendChild(new FakeNode('DIV'));
  const input = wrapper.appendChild(new FakeNode('INPUT'));

  const snapshot = await captureBrowserSnapshot(page, { pageId: randomUUID() });
  const targetHandle = makeHandle(input);

  // Insert and remove a clear-button sibling inside input.parentNode
  const clearSuffix = new FakeNode('SPAN');
  deliver([
    {
      type: 'childList',
      target: wrapper,
      addedNodes: [clearSuffix],
      removedNodes: [],
    },
    {
      type: 'childList',
      target: wrapper,
      addedNodes: [],
      removedNodes: [clearSuffix],
    },
  ]);

  // Toggle purely visual / focus / tooltip attributes on target and wrapper
  deliver(
    [
      { type: 'attributes', target: input, attributeName: 'class' },
      { type: 'attributes', target: input, attributeName: 'style' },
      { type: 'attributes', target: input, attributeName: 'aria-describedby' },
      { type: 'attributes', target: input, attributeName: 'tabindex' },
      { type: 'attributes', target: input, attributeName: 'data-focus' },
      { type: 'attributes', target: wrapper, attributeName: 'class' },
      { type: 'attributes', target: wrapper, attributeName: 'style' },
    ],
    { viaTakeRecords: true },
  );

  assert.equal(
    await snapshotTargetUnchanged(
      page,
      snapshot.snapshotId,
      'main',
      mainFrame,
      targetHandle,
    ),
    true,
  );

  // Moving/re-inserting the target itself must be rejected.
  deliver([
    {
      type: 'childList',
      target: wrapper,
      addedNodes: [input],
      removedNodes: [input],
    },
  ]);
  assert.equal(
    await snapshotTargetUnchanged(
      page,
      snapshot.snapshotId,
      'main',
      mainFrame,
      targetHandle,
    ),
    false,
  );
});

test('newDomWitness rejects remount, content change, semantic attributes, and ancestor hiding', async () => {
  const semanticAttrs = [
    'disabled',
    'aria-disabled',
    'readonly',
    'hidden',
    'aria-hidden',
    'type',
    'name',
    'role',
    'aria-label',
    'aria-labelledby',
    'title',
    'href',
    'action',
    'formaction',
    'method',
    'formmethod',
    'target',
    'download',
    'value',
    'src',
    'onclick',
    'onsubmit',
  ];

  for (const attr of semanticAttrs) {
    const { FakeNode, body, page, mainFrame, deliver, makeHandle } =
      createDomWitnessHarness();
    const button = body.appendChild(new FakeNode('BUTTON'));
    const snapshot = await captureBrowserSnapshot(page, {
      pageId: randomUUID(),
    });
    deliver([{ type: 'attributes', target: button, attributeName: attr }]);
    assert.equal(
      await snapshotTargetUnchanged(
        page,
        snapshot.snapshotId,
        'main',
        mainFrame,
        makeHandle(button),
      ),
      false,
      `semantic attribute '${attr}' on target must invalidate witness`,
    );
  }

  // Descendant characterData change (label turned to "删除")
  {
    const { FakeNode, body, page, mainFrame, deliver, makeHandle } =
      createDomWitnessHarness();
    const button = body.appendChild(new FakeNode('BUTTON'));
    const labelSpan = button.appendChild(new FakeNode('SPAN'));
    const textNode = labelSpan.appendChild(new FakeNode('#text'));
    const snapshot = await captureBrowserSnapshot(page, {
      pageId: randomUUID(),
    });
    deliver([{ type: 'characterData', target: textNode }]);
    assert.equal(
      await snapshotTargetUnchanged(
        page,
        snapshot.snapshotId,
        'main',
        mainFrame,
        makeHandle(button),
      ),
      false,
      'descendant text mutation must invalidate witness',
    );
  }

  // Ancestor hidden / aria-hidden / subtree replacement
  for (const scenario of [
    'ancestor-hidden',
    'ancestor-aria-hidden',
    'subtree-replace',
  ]) {
    const { FakeNode, body, page, mainFrame, deliver, makeHandle } =
      createDomWitnessHarness();
    const section = body.appendChild(new FakeNode('SECTION'));
    const button = section.appendChild(new FakeNode('BUTTON'));
    const snapshot = await captureBrowserSnapshot(page, {
      pageId: randomUUID(),
    });
    if (scenario === 'ancestor-hidden') {
      deliver([
        { type: 'attributes', target: section, attributeName: 'hidden' },
      ]);
    } else if (scenario === 'ancestor-aria-hidden') {
      deliver([
        { type: 'attributes', target: section, attributeName: 'aria-hidden' },
      ]);
    } else {
      deliver([
        {
          type: 'childList',
          target: body,
          addedNodes: [section],
          removedNodes: [section],
        },
      ]);
    }
    assert.equal(
      await snapshotTargetUnchanged(
        page,
        snapshot.snapshotId,
        'main',
        mainFrame,
        makeHandle(button),
      ),
      false,
      `${scenario} must invalidate witness`,
    );
  }
});

test('markPreDispatchVersionConflict and isPreDispatchVersionConflict stay off-schema and mark pre-dispatch executor conflicts only', async () => {
  const baseResult = {
    requestId: randomUUID(),
    actionId: randomUUID(),
    status: 'failed',
    data: {},
    reasonCode: STABLE_REASON_CODES.VERSION_CONFLICT,
    evidenceRefs: [],
  };

  assert.equal(isPreDispatchVersionConflict(null), false);
  assert.equal(isPreDispatchVersionConflict(undefined), false);
  assert.equal(isPreDispatchVersionConflict(baseResult), false);

  const marked = markPreDispatchVersionConflict(baseResult);
  assert.equal(marked, baseResult);
  assert.equal(isPreDispatchVersionConflict(marked), true);
  assert.equal(
    isPreDispatchVersionConflict({ ...marked }),
    false,
    'shallow clone must not inherit WeakSet mark unless explicitly forwarded',
  );
  assert.equal(
    validateContract('ToolResult', marked).success,
    true,
    'marking must not alter ToolResult contract fields',
  );

  // Non-VERSION_CONFLICT results are never marked.
  const notFound = markPreDispatchVersionConflict({
    ...baseResult,
    reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
  });
  assert.equal(isPreDispatchVersionConflict(notFound), false);

  // Verify ToolExecutor marks pre-dispatch stale-snapshot VERSION_CONFLICT for
  // click, hover, type_text, select_option, press, and wait_for.
  const pageId = randomUUID();
  const activeSnapshot = {
    snapshotId: randomUUID(),
    pageId,
    frameIds: ['main'],
    displayUrl: 'https://fixture.test/app',
    title: 'App',
    responseStatus: 200,
    capturedAt: new Date().toISOString(),
    stateVersion: 2,
    viewport: { width: 1280, height: 720 },
    nodes: [
      {
        nodeId: 'testid_btn',
        frameId: 'main',
        role: 'button',
        name: '查询',
        text: '查询',
        visible: true,
        enabled: true,
        bounds: { left: 0, top: 0, width: 60, height: 30 },
      },
    ],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  };
  const staleTarget = {
    snapshotId: randomUUID(),
    pageId,
    nodeId: 'testid_btn',
    frameId: 'main',
  };

  const fakePage = {
    url: () => 'https://fixture.test/app',
    isClosed: () => false,
    context: () => ({ browser: () => ({ isConnected: () => true }) }),
    mainFrame: () => ({ url: () => 'https://fixture.test/app' }),
    frames: () => [{ url: () => 'https://fixture.test/app' }],
    viewportSize: () => ({ width: 1280, height: 720 }),
    evaluateHandle: async () => ({
      evaluate: async () => ({ structural: 0, lastAt: 0, now: 0 }),
      dispose: async () => {},
    }),
  };

  const executor = new ToolExecutor();
  const ctx = {
    page: fakePage,
    pageId,
    stateVersion: 2,
    currentSnapshot: activeSnapshot,
    policy: new PolicyInterceptor({
      mode: 'non_submitting',
      allowedOrigins: ['https://fixture.test'],
    }),
    recorder: new SessionRecorder({
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
    }),
    captureScreenshot: async () => {
      throw new Error('not expected');
    },
    waiter: new WaitAndRecoveryManager(),
  };

  const toolCalls = [
    { name: 'click', args: { target: staleTarget } },
    { name: 'hover', args: { target: staleTarget } },
    { name: 'type_text', args: { target: staleTarget, text: 'hello' } },
    { name: 'select_option', args: { target: staleTarget, value: 'opt1' } },
    { name: 'press', args: { target: staleTarget, key: 'Enter' } },
    {
      name: 'wait_for',
      args: {
        pageId,
        condition: 'element_visible',
        target: staleTarget,
        timeoutMs: 500,
      },
    },
  ];

  for (const call of toolCalls) {
    const { result } = await executor.execute(call, ctx);
    assert.equal(result.status, 'failed', `${call.name} should fail`);
    assert.equal(
      result.reasonCode,
      STABLE_REASON_CODES.VERSION_CONFLICT,
      `${call.name} should return VERSION_CONFLICT`,
    );
    assert.equal(
      isPreDispatchVersionConflict(result),
      true,
      `${call.name} pre-dispatch VERSION_CONFLICT must be marked`,
    );
  }
});
