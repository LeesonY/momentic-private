import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { WaitAndRecoveryManager } from '../dist/waiter.js';
import {
  getTrackedMainDocumentStatus,
  hasPendingMainDocumentNavigation,
  isTrackedMainDocumentResponseCurrent,
  trackPageMainDocumentResponses,
} from '../dist/snapshot.js';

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

function createTrackedNavPage(initialUrl) {
  let currentUrl = initialUrl;
  let closed = false;
  const page = new EventEmitter();
  const frame = {
    url: () => currentUrl,
    page: () => page,
  };
  page.url = () => currentUrl;
  page.mainFrame = () => frame;
  page.isClosed = () => closed;
  page.setUrl = (nextUrl) => {
    currentUrl = nextUrl;
  };
  page.markClosed = () => {
    closed = true;
    page.emit('close');
  };
  trackPageMainDocumentResponses(page);
  return { page, frame };
}

test('beginDomSettle waits for pending main-document commit and domcontentloaded when execution context is destroyed before framenavigated', async () => {
  const waiter = new WaitAndRecoveryManager();
  const { page, frame } = createTrackedNavPage(
    'http://127.0.0.1:4100/js-redirect',
  );
  const req1 = {
    url: () => 'http://127.0.0.1:4100/js-redirect',
    isNavigationRequest: () => true,
    frame: () => frame,
  };
  page.emit('request', req1);
  page.emit('response', {
    url: () => 'http://127.0.0.1:4100/js-redirect',
    status: () => 200,
    request: () => req1,
    frame: () => frame,
  });
  page.emit('framenavigated', frame);
  assert.equal(getTrackedMainDocumentStatus(page), 200);

  let polls = 0;
  let dclWaited = false;
  page.waitForLoadState = async (state) => {
    assert.equal(state, 'domcontentloaded');
    await new Promise((resolve) => setTimeout(resolve, 10));
    dclWaited = true;
  };
  page.evaluateHandle = async () => ({
    evaluate: async (fn) => {
      if (String(fn).includes('stop')) return;
      polls += 1;
      if (polls === 1) return { structural: 0, lastAt: 0, now: 0 };
      // Reproduce Chromium CDP order: navigation request+response arrive,
      // Runtime.executionContextsCleared destroys the old handle while
      // Page.frameNavigated is still in flight (~15ms later).
      const req2 = {
        url: () => 'http://127.0.0.1:4100/missing',
        isNavigationRequest: () => true,
        frame: () => frame,
      };
      page.emit('request', req2);
      page.emit('response', {
        url: () => 'http://127.0.0.1:4100/missing',
        status: () => 404,
        request: () => req2,
        frame: () => frame,
      });
      assert.equal(hasPendingMainDocumentNavigation(page), true);
      setTimeout(() => {
        page.setUrl('http://127.0.0.1:4100/missing');
        page.emit('framenavigated', frame);
      }, 20);
      throw new Error(
        'jsHandle.evaluate: Execution context was destroyed, most likely because of a navigation',
      );
    },
    dispose: async () => {},
  });

  const beforeCloseListeners = page.listenerCount('close');
  const obs = await waiter.beginDomSettle(page, { quietMs: 300, maxMs: 2000 });
  const settled = await obs.settle();
  await obs.stop();

  assert.equal(settled.stable, true);
  assert.equal(page.url(), 'http://127.0.0.1:4100/missing');
  assert.equal(getTrackedMainDocumentStatus(page), 404);
  assert.equal(hasPendingMainDocumentNavigation(page), false);
  assert.equal(dclWaited, true);
  assert.equal(
    page.listenerCount('close'),
    beforeCloseListeners,
    'temporary close listener must be cleaned up',
  );
});

test('beginDomSettle waits for pending commit when execution context is destroyed during probe installation', async () => {
  const waiter = new WaitAndRecoveryManager();
  const { page, frame } = createTrackedNavPage(
    'http://127.0.0.1:4100/js-redirect',
  );
  const req2 = {
    url: () => 'http://127.0.0.1:4100/missing',
    isNavigationRequest: () => true,
    frame: () => frame,
  };
  page.emit('request', req2);
  page.emit('response', {
    url: () => 'http://127.0.0.1:4100/missing',
    status: () => 404,
    request: () => req2,
    frame: () => frame,
  });
  page.evaluateHandle = async () => {
    setTimeout(() => {
      page.setUrl('http://127.0.0.1:4100/missing');
      page.emit('framenavigated', frame);
    }, 15);
    throw new Error(
      'page.evaluateHandle: Execution context was destroyed, most likely because of a navigation',
    );
  };

  const obs = await waiter.beginDomSettle(page, { quietMs: 300, maxMs: 2000 });
  const settled = await obs.settle();
  await obs.stop();

  assert.equal(settled.stable, true);
  assert.equal(page.url(), 'http://127.0.0.1:4100/missing');
  assert.equal(getTrackedMainDocumentStatus(page), 404);
});

test('204/205 and aborted/download navigation requests do not block beginDomSettle, while maxMs/abort/close bound pending waits', async () => {
  const waiter = new WaitAndRecoveryManager();

  // 1. 204 response is not treated as pending navigation
  {
    const { page, frame } = createTrackedNavPage('http://127.0.0.1:4100/a');
    const req204 = {
      url: () => 'http://127.0.0.1:4100/nocontent',
      isNavigationRequest: () => true,
      frame: () => frame,
    };
    page.emit('request', req204);
    assert.equal(hasPendingMainDocumentNavigation(page), true);
    page.emit('response', {
      url: () => 'http://127.0.0.1:4100/nocontent',
      status: () => 204,
      request: () => req204,
      frame: () => frame,
    });
    assert.equal(hasPendingMainDocumentNavigation(page), false);
    page.evaluateHandle = async () => ({
      evaluate: async (fn) =>
        String(fn).includes('stop')
          ? undefined
          : { structural: 0, lastAt: 0, now: 0 },
      dispose: async () => {},
    });
    const obs = await waiter.beginDomSettle(page, { quietMs: 0, maxMs: 500 });
    const res = await obs.settle();
    await obs.stop();
    assert.equal(res.stable, true);
  }

  // 2. Aborted navigation (e.g. download) clears pending state
  {
    const { page, frame } = createTrackedNavPage('http://127.0.0.1:4100/a');
    const reqDl = {
      url: () => 'http://127.0.0.1:4100/report.bin',
      isNavigationRequest: () => true,
      frame: () => frame,
    };
    page.emit('request', reqDl);
    assert.equal(hasPendingMainDocumentNavigation(page), true);
    page.emit('requestfailed', reqDl);
    assert.equal(hasPendingMainDocumentNavigation(page), false);
  }

  // 3. Signal abort releases a pending navigation wait immediately
  {
    const { page, frame } = createTrackedNavPage('http://127.0.0.1:4100/a');
    const reqSlow = {
      url: () => 'http://127.0.0.1:4100/slow',
      isNavigationRequest: () => true,
      frame: () => frame,
    };
    page.emit('request', reqSlow);
    page.evaluateHandle = async () => {
      throw new Error('Execution context was destroyed');
    };
    const controller = new AbortController();
    setTimeout(() => controller.abort('cancelled'), 15);
    const obs = await waiter.beginDomSettle(page, {
      quietMs: 300,
      maxMs: 5000,
    });
    const res = await obs.settle(controller.signal);
    await obs.stop();
    assert.equal(res.stable, false);
    assert.ok(res.waitedMs < 1000);
    assert.equal(page.listenerCount('close'), 0);
  }

  // 4. Page close releases a pending navigation wait immediately
  {
    const { page, frame } = createTrackedNavPage('http://127.0.0.1:4100/a');
    const reqSlow = {
      url: () => 'http://127.0.0.1:4100/slow',
      isNavigationRequest: () => true,
      frame: () => frame,
    };
    page.emit('request', reqSlow);
    page.evaluateHandle = async () => {
      throw new Error('Execution context was destroyed');
    };
    setTimeout(() => page.markClosed(), 15);
    const obs = await waiter.beginDomSettle(page, {
      quietMs: 300,
      maxMs: 5000,
    });
    const res = await obs.settle();
    await obs.stop();
    assert.ok(res.waitedMs < 1000);
    assert.equal(page.listenerCount('close'), 0);
  }
});

test('isTrackedMainDocumentResponseCurrent detects a superseded goto response after synchronous JS redirect', () => {
  const { page, frame } = createTrackedNavPage('http://127.0.0.1:4100/start');
  const req1 = {
    url: () => 'http://127.0.0.1:4100/js-redirect',
    isNavigationRequest: () => true,
    frame: () => frame,
  };
  const res1 = {
    url: () => 'http://127.0.0.1:4100/js-redirect',
    status: () => 200,
    request: () => req1,
    frame: () => frame,
  };
  page.emit('request', req1);
  page.emit('response', res1);
  page.setUrl('http://127.0.0.1:4100/js-redirect');
  page.emit('framenavigated', frame);
  assert.equal(isTrackedMainDocumentResponseCurrent(page, res1), true);

  // Same-document SPA pushState keeps res1 current.
  page.setUrl('http://127.0.0.1:4100/js-redirect/spa-step');
  page.emit('framenavigated', frame);
  assert.equal(isTrackedMainDocumentResponseCurrent(page, res1), true);

  // A new main-frame document commit supersedes res1.
  const req2 = {
    url: () => 'http://127.0.0.1:4100/missing',
    isNavigationRequest: () => true,
    frame: () => frame,
  };
  const res2 = {
    url: () => 'http://127.0.0.1:4100/missing',
    status: () => 404,
    request: () => req2,
    frame: () => frame,
  };
  page.emit('request', req2);
  page.emit('response', res2);
  page.setUrl('http://127.0.0.1:4100/missing');
  page.emit('framenavigated', frame);
  assert.equal(isTrackedMainDocumentResponseCurrent(page, res1), false);
  assert.equal(isTrackedMainDocumentResponseCurrent(page, res2), true);
  // Minimal mock responses without .request() stay compatible.
  assert.equal(
    isTrackedMainDocumentResponseCurrent(page, { status: () => 200 }),
    true,
  );
});

function multiNodeSnapshot(nodes, overrides = {}) {
  return {
    displayUrl: 'https://fixture.test/table',
    title: 'Data Table',
    capturedAt: '2026-12-10T00:00:00.000Z',
    nodes,
    ...overrides,
  };
}

test('computeFingerprint preserves DOM order so row reordering produces a different fingerprint while ignoring focused/bounds/capturedAt', () => {
  const waiter = new WaitAndRecoveryManager();
  const rowA = {
    frameId: 'main',
    nodeId: 'main_text_0',
    role: 'cell',
    name: 'Alpha',
    text: 'Alpha',
    visible: true,
    enabled: true,
    bounds: { left: 0, top: 10, width: 100, height: 20 },
  };
  const rowB = {
    frameId: 'main',
    nodeId: 'main_text_1',
    role: 'cell',
    name: 'Beta',
    text: 'Beta',
    visible: true,
    enabled: true,
    bounds: { left: 0, top: 40, width: 100, height: 20 },
  };
  const asc = waiter.computeFingerprint(multiNodeSnapshot([rowA, rowB]));
  const desc = waiter.computeFingerprint(multiNodeSnapshot([rowB, rowA]));
  assert.notEqual(
    asc,
    desc,
    'row reordering must produce a distinct fingerprint',
  );

  // Ephemeral metadata (nodeId, focused, bounds, capturedAt) must NOT change fingerprint.
  const withNoise = waiter.computeFingerprint(
    multiNodeSnapshot(
      [
        {
          ...rowA,
          nodeId: 'main_text_99',
          focused: true,
          bounds: { left: 15, top: 25, width: 120, height: 30 },
        },
        {
          ...rowB,
          nodeId: 'main_text_100',
          focused: false,
        },
      ],
      { capturedAt: '2026-12-10T09:59:59.000Z' },
    ),
  );
  assert.equal(asc, withNoise);
});

test('computeFingerprint distinguishes selected, invalid, ariaPageNumber, value, and text differing from name while excluding sensitive nodes', () => {
  const waiter = new WaitAndRecoveryManager();
  const page1 = waiter.computeFingerprint(
    multiNodeSnapshot([
      {
        frameId: 'main',
        nodeId: 'p1',
        role: 'listitem',
        name: '1',
        text: '1',
        ariaPageNumber: '1',
        selected: true,
        visible: true,
        enabled: true,
      },
      {
        frameId: 'main',
        nodeId: 'p2',
        role: 'listitem',
        name: '2',
        text: '2',
        ariaPageNumber: '2',
        selected: false,
        visible: true,
        enabled: true,
      },
    ]),
  );
  const page2 = waiter.computeFingerprint(
    multiNodeSnapshot([
      {
        frameId: 'main',
        nodeId: 'p1',
        role: 'listitem',
        name: '1',
        text: '1',
        ariaPageNumber: '1',
        selected: false,
        visible: true,
        enabled: true,
      },
      {
        frameId: 'main',
        nodeId: 'p2',
        role: 'listitem',
        name: '2',
        text: '2',
        ariaPageNumber: '2',
        selected: true,
        visible: true,
        enabled: true,
      },
    ]),
  );
  assert.notEqual(page1, page2);

  const valA = waiter.computeFingerprint(
    multiNodeSnapshot([
      {
        frameId: 'main',
        nodeId: 'sel',
        role: 'combobox',
        name: '状态',
        text: '启用',
        value: '启用',
        visible: true,
        enabled: true,
      },
    ]),
  );
  const valB = waiter.computeFingerprint(
    multiNodeSnapshot([
      {
        frameId: 'main',
        nodeId: 'sel',
        role: 'combobox',
        name: '状态',
        text: '停用',
        value: '停用',
        visible: true,
        enabled: true,
      },
    ]),
  );
  assert.notEqual(valA, valB);

  const validField = waiter.computeFingerprint(
    multiNodeSnapshot([
      {
        frameId: 'main',
        nodeId: 'field',
        role: 'textbox',
        name: '名称',
        text: '',
        value: '',
        invalid: false,
        visible: true,
        enabled: true,
      },
    ]),
  );
  const invalidField = waiter.computeFingerprint(
    multiNodeSnapshot([
      {
        frameId: 'main',
        nodeId: 'field',
        role: 'textbox',
        name: '名称',
        text: '',
        value: '',
        invalid: true,
        visible: true,
        enabled: true,
      },
    ]),
  );
  assert.notEqual(validField, invalidField);

  // Sensitive nodes must be excluded from fingerprint hashing.
  const secret1 = waiter.computeFingerprint(
    multiNodeSnapshot([
      {
        frameId: 'main',
        nodeId: 'pwd',
        role: 'password',
        name: '密码',
        text: 'secret-one',
        value: 'secret-one',
        sensitive: true,
        visible: true,
        enabled: true,
      },
    ]),
  );
  const secret2 = waiter.computeFingerprint(
    multiNodeSnapshot([
      {
        frameId: 'main',
        nodeId: 'pwd',
        role: 'password',
        name: '密码',
        text: 'secret-two',
        value: 'secret-two',
        sensitive: true,
        visible: true,
        enabled: true,
      },
    ]),
  );
  assert.equal(secret1, secret2);
});

test('3-state sort cycle allows 2 full rounds and blocks round 3 before dispatch', () => {
  const waiter = new WaitAndRecoveryManager();
  const fpDefault = waiter.computeFingerprint(snapshot('Default'));
  const fpAsc = waiter.computeFingerprint(snapshot('Asc'));
  const fpDesc = waiter.computeFingerprint(snapshot('Desc'));

  const transitions = [
    [fpDefault, fpAsc],
    [fpAsc, fpDesc],
    [fpDesc, fpDefault],
    [fpDefault, fpAsc],
    [fpAsc, fpDesc],
    [fpDesc, fpDefault],
  ];
  for (const [pre, post] of transitions) {
    assert.doesNotThrow(() =>
      waiter.assertActionPermitted('click', 'sort_col', pre),
    );
    waiter.recordActionCompleted('click', 'sort_col', pre, post);
  }

  assert.throws(
    () => waiter.assertActionPermitted('click', 'sort_col', fpDefault),
    /REPEATED_ACTION_LIMIT/,
  );
});

test('pagination 1->2->1 round-trip is permitted, forward pagination is unbounded, and round 3 oscillation is blocked', () => {
  const waiter = new WaitAndRecoveryManager();
  const fp1 = waiter.computeFingerprint(snapshot('Page 1'));
  const fp2 = waiter.computeFingerprint(snapshot('Page 2'));
  const fp3 = waiter.computeFingerprint(snapshot('Page 3'));

  // Round 1: 1 -> 2 -> 1
  assert.doesNotThrow(() =>
    waiter.assertActionPermitted('click', 'page_2', fp1),
  );
  waiter.recordActionCompleted('click', 'page_2', fp1, fp2);
  assert.doesNotThrow(() =>
    waiter.assertActionPermitted('click', 'page_1', fp2),
  );
  waiter.recordActionCompleted('click', 'page_1', fp2, fp1);

  // Round 2 (re-verify): 1 -> 2 -> 1
  assert.doesNotThrow(() =>
    waiter.assertActionPermitted('click', 'page_2', fp1),
  );
  waiter.recordActionCompleted('click', 'page_2', fp1, fp2);
  assert.doesNotThrow(() =>
    waiter.assertActionPermitted('click', 'page_1', fp2),
  );
  waiter.recordActionCompleted('click', 'page_1', fp2, fp1);

  // Branching to Page 3 is still allowed!
  assert.doesNotThrow(() =>
    waiter.assertActionPermitted('click', 'page_3', fp1),
  );
  // Entering Round 3 back into Page 2 is blocked before dispatch.
  assert.throws(
    () => waiter.assertActionPermitted('click', 'page_2', fp1),
    /REPEATED_ACTION_LIMIT/,
  );
  // Stepping forward to Page 3 breaks the cycle.
  waiter.recordActionCompleted('click', 'page_3', fp1, fp3);
  assert.doesNotThrow(() =>
    waiter.assertActionPermitted('click', 'page_2', fp3),
  );
});

test('hover followed by click is permitted, progress click does not count as inert, and inert 3rd click is blocked', () => {
  const waiter = new WaitAndRecoveryManager();
  const fp0 = waiter.computeFingerprint(snapshot('Initial'));
  const fp1 = waiter.computeFingerprint(snapshot('Updated'));

  // Hover (inert) followed by click on same target is permitted.
  waiter.assertActionPermitted('hover', 'target_1', fp0);
  waiter.recordActionCompleted('hover', 'target_1', fp0, fp0);
  assert.doesNotThrow(() =>
    waiter.assertActionPermitted('click', 'target_1', fp0),
  );
  waiter.recordActionCompleted('click', 'target_1', fp0, fp1);

  // First click made progress (fp0 -> fp1); next 2 clicks at fp1 are inert
  // attempts #1 and #2, and the 3rd inert attempt at fp1 is blocked.
  assert.doesNotThrow(() =>
    waiter.assertActionPermitted('click', 'target_1', fp1),
  );
  waiter.recordActionCompleted('click', 'target_1', fp1, fp1);
  assert.doesNotThrow(() =>
    waiter.assertActionPermitted('click', 'target_1', fp1),
  );
  waiter.recordActionCompleted('click', 'target_1', fp1, fp1);
  assert.throws(
    () => waiter.assertActionPermitted('click', 'target_1', fp1),
    /REPEATED_ACTION_LIMIT/,
  );
});

test('true A<->B loop on a toggle button blocks round 3 and recordStateChange resets cycle guard', () => {
  const waiter = new WaitAndRecoveryManager();
  const fpA = waiter.computeFingerprint(snapshot('State A'));
  const fpB = waiter.computeFingerprint(snapshot('State B'));

  for (let round = 0; round < 2; round++) {
    assert.doesNotThrow(() =>
      waiter.assertActionPermitted('click', 'toggle', fpA),
    );
    waiter.recordActionCompleted('click', 'toggle', fpA, fpB);
    assert.doesNotThrow(() =>
      waiter.assertActionPermitted('click', 'toggle', fpB),
    );
    waiter.recordActionCompleted('click', 'toggle', fpB, fpA);
  }
  assert.throws(
    () => waiter.assertActionPermitted('click', 'toggle', fpA),
    /REPEATED_ACTION_LIMIT/,
  );

  // A real state change barrier resets the cyclic guard.
  waiter.recordStateChange('type_text', 'filter_input');
  assert.doesNotThrow(() =>
    waiter.assertActionPermitted('click', 'toggle', fpA),
  );
});
