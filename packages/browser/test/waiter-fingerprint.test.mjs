import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { WaitAndRecoveryManager } from '../dist/waiter.js';
import { BrowserSessionImpl } from '../dist/session.js';
import {
  captureBrowserSnapshot,
  getSnapshotStateDigest,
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

function createMinimalSnapshotDouble(buildTree) {
  function matchesSimple(el, rawRule) {
    let rule = rawRule.trim();
    if (!rule || rule === '*') return true;
    if (rule.includes(':not(')) {
      rule = rule.replace(/:not\(([^)]+)\)/g, (_m, inner) => {
        if (matchesSimple(el, inner)) return '__NEVER_MATCH__';
        return '';
      });
      if (rule.includes('__NEVER_MATCH__')) return false;
    }
    if (rule.includes(':checked')) {
      if (!el.checked) return false;
      rule = rule.replace(':checked', '');
    }
    if (rule.includes(':disabled')) {
      if (!el.disabled) return false;
      rule = rule.replace(':disabled', '');
    }
    for (const m of [
      ...rule.matchAll(/\[([^=\]]+)(?:="([^"]*)")?(?:\s+i)?\]/g),
    ]) {
      const attrName = m[1].trim();
      const expected = m[2];
      const actual = el.getAttribute(attrName);
      if (actual === null) return false;
      if (
        expected !== undefined &&
        actual.toLowerCase() !== expected.toLowerCase()
      ) {
        return false;
      }
      rule = rule.replace(m[0], '');
    }
    const classes = [...rule.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
    for (const cls of classes) {
      if (!el.classList.includes(cls)) return false;
    }
    rule = rule.replace(/\.[\w-]+/g, '').trim();
    if (rule && rule !== el.tagName.toLowerCase()) return false;
    return true;
  }

  function matchesPart(el, part) {
    const trimmed = part.trim();
    if (!trimmed) return false;
    if (trimmed.includes('>')) {
      const segs = trimmed
        .split('>')
        .map((s) => s.trim())
        .filter(Boolean);
      if (!matchesSimple(el, segs[segs.length - 1])) return false;
      let cur = el.parentElement;
      for (let i = segs.length - 2; i >= 0; i--) {
        if (segs[i] === ':scope') return true;
        if (!cur || !matchesSimple(cur, segs[i])) return false;
        cur = cur.parentElement;
      }
      return true;
    }
    const parts = trimmed.split(/\s+/).filter(Boolean);
    if (parts.length === 1) return matchesSimple(el, parts[0]);
    if (!matchesSimple(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchesSimple(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }

  function matchesSelector(el, selector) {
    return selector.split(',').some((part) => matchesPart(el, part));
  }

  class Element {
    constructor(tagName, props = {}, children = []) {
      this.tagName = tagName.toUpperCase();
      this.attributes = { ...(props.attrs ?? {}) };
      this.classList = (props.classes ?? '').split(/\s+/).filter(Boolean);
      this.style = {
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        position: 'static',
        zIndex: 'auto',
        pointerEvents: 'auto',
        ...(props.style ?? {}),
      };
      this.type = props.type ?? this.attributes.type ?? '';
      this.checked = Boolean(props.checked);
      this.disabled = Boolean(props.disabled);
      this.readOnly = Boolean(props.readOnly);
      this.value = props.value ?? '';
      this.placeholder = this.attributes.placeholder ?? '';
      this.rect = props.rect ?? { left: 10, top: 10, width: 120, height: 32 };
      this.parentElement = null;
      this.parentNode = null;
      this.children = [];
      this.childNodes = [];
      this.isConnected = true;
      if (props.text) {
        this.childNodes.push({ nodeType: 3, nodeValue: props.text });
      }
      for (const child of children) this.append(child);
    }
    append(child) {
      child.parentElement = this;
      child.parentNode = this;
      this.children.push(child);
      this.childNodes.push(child);
    }
    get textContent() {
      return this.childNodes
        .map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent))
        .join('');
    }
    get innerText() {
      return this.textContent;
    }
    getAttribute(key) {
      return Object.prototype.hasOwnProperty.call(this.attributes, key)
        ? this.attributes[key]
        : null;
    }
    hasAttribute(key) {
      return this.getAttribute(key) !== null;
    }
    getRootNode() {
      return document;
    }
    matches(selector) {
      return matchesSelector(this, selector);
    }
    closest(selector) {
      if (this.matches(selector)) return this;
      for (let cur = this.parentElement; cur; cur = cur.parentElement) {
        if (cur.matches(selector)) return cur;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (selector === '*' || child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    getBoundingClientRect() {
      if (this.style.display === 'none' || this.hasAttribute('hidden')) {
        return { left: 0, top: 0, width: 0, height: 0 };
      }
      return this.rect;
    }
    checkVisibility() {
      const hiddenSelf = (node) =>
        node.hasAttribute('hidden') ||
        node.style.display === 'none' ||
        node.style.visibility === 'hidden' ||
        node.style.opacity === '0';
      if (hiddenSelf(this)) return false;
      for (let cur = this.parentElement; cur; cur = cur.parentElement) {
        if (hiddenSelf(cur)) return false;
      }
      return true;
    }
  }
  class HTMLInputElement extends Element {}
  class HTMLButtonElement extends Element {}
  class HTMLSelectElement extends Element {}
  class HTMLTextAreaElement extends Element {}

  const h = (tag, props = {}, ...children) => {
    const lower = tag.toLowerCase();
    const Ctor =
      lower === 'input'
        ? HTMLInputElement
        : lower === 'button'
          ? HTMLButtonElement
          : lower === 'select'
            ? HTMLSelectElement
            : lower === 'textarea'
              ? HTMLTextAreaElement
              : Element;
    return new Ctor(tag, props, children);
  };

  const body = h('body');
  const html = h('html', {}, body);
  buildTree(h, body);

  const document = {
    baseURI: 'https://fixture.test/p36b',
    documentElement: html,
    body,
    activeElement: body,
    querySelectorAll: (selector) => html.querySelectorAll(selector),
  };
  const dom = createContext({
    document,
    window: { getComputedStyle: (el) => el.style },
    Element,
    HTMLInputElement,
    HTMLButtonElement,
    HTMLSelectElement,
    HTMLTextAreaElement,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  const mainFrame = {
    url: () => 'https://fixture.test/p36b',
    name: () => '',
    async evaluateHandle(fn, args) {
      const value = runInContext(`(${fn})`, dom)(args);
      return {
        value,
        evaluate: async (inspect, handle) => inspect(value, handle?.value),
        dispose: async () => {},
      };
    },
  };
  return {
    url: () => 'https://fixture.test/p36b',
    title: async () => 'P36b DOM Double',
    viewportSize: () => ({ width: 1280, height: 720 }),
    frames: () => [mainFrame],
    mainFrame: () => mainFrame,
    isClosed: () => false,
  };
}

test('P36b Sample A: el-cascader__tags populate combobox.value (excluding close icon, redacting private tags) and update stateDigest', async () => {
  const waiter = new WaitAndRecoveryManager();
  const buildCascaderPage = (tags, criteria = [], options = {}) =>
    createMinimalSnapshotDouble((h, body) => {
      const tagNodes = tags.map((label) =>
        h(
          'span',
          {
            classes: 'el-tag is-closable',
            attrs: options.sensitiveTag ? { 'data-sensitive': 'true' } : {},
          },
          h('span', { classes: 'el-tag__content' }, h('span', { text: label })),
          h('i', { classes: 'el-icon el-tag__close', text: '×' }),
        ),
      );
      body.append(
        h(
          'div',
          {
            classes: 'el-cascader el-tooltip__trigger',
            attrs: { 'data-testid': 'search-cascader' },
          },
          h(
            'div',
            { classes: 'el-input' },
            h(
              'div',
              { classes: 'el-input__wrapper' },
              h('input', {
                classes: 'el-input__inner',
                type: 'text',
                readOnly: true,
                value: tags.length > 0 ? ' ' : '',
                attrs: { placeholder: '请选择' },
              }),
            ),
          ),
          h('div', { classes: 'el-cascader__tags' }, ...tagNodes),
        ),
      );
      if (criteria.length > 0) {
        body.append(
          h(
            'div',
            { classes: 'fc-search-criteria' },
            ...criteria.map((item) =>
              h(
                'div',
                { classes: 'fc-search-criteria-item' },
                h('label', { text: item }),
              ),
            ),
          ),
        );
      }
      if (options.popperOpen) {
        body.append(
          h(
            'div',
            { classes: 'el-popper el-cascader__dropdown' },
            h('div', { classes: 'el-cascader-panel', text: '操作人' }),
          ),
        );
      }
    });

  const emptySnap = await captureBrowserSnapshot(buildCascaderPage([]), {
    pageId: randomUUID(),
  });
  const emptyCombo = emptySnap.nodes.find(
    (n) => n.nodeId === 'testid_search-cascader',
  );
  assert.equal(emptyCombo?.role, 'combobox');
  assert.equal(emptyCombo?.placeholder, '请选择');
  assert.equal(emptyCombo?.value, undefined);

  const popperSnap = await captureBrowserSnapshot(
    buildCascaderPage([], [], { popperOpen: true }),
    { pageId: randomUUID() },
  );
  assert.notEqual(
    getSnapshotStateDigest(emptySnap),
    getSnapshotStateDigest(popperSnap),
    'visible .el-cascader__dropdown/.el-cascader-panel must change stateDigest',
  );

  const singleSnap = await captureBrowserSnapshot(
    buildCascaderPage(['操作人']),
    { pageId: randomUUID() },
  );
  const singleCombo = singleSnap.nodes.find(
    (n) => n.nodeId === 'testid_search-cascader',
  );
  assert.equal(singleCombo?.value, '操作人');
  assert.notEqual(
    waiter.computeFingerprint(emptySnap),
    waiter.computeFingerprint(singleSnap),
  );
  assert.notEqual(
    getSnapshotStateDigest(emptySnap),
    getSnapshotStateDigest(singleSnap),
  );

  const multiSnap = await captureBrowserSnapshot(
    buildCascaderPage(['系统内置', '+ 1'], ['角色类型：系统内置']),
    { pageId: randomUUID() },
  );
  assert.equal(
    multiSnap.nodes.find((n) => n.nodeId === 'testid_search-cascader')?.value,
    '系统内置, + 1',
  );
  assert.notEqual(
    waiter.computeFingerprint(singleSnap),
    waiter.computeFingerprint(multiSnap),
  );

  const privateSnap = await captureBrowserSnapshot(
    buildCascaderPage(['绝密Token'], [], { sensitiveTag: true }),
    { pageId: randomUUID() },
  );
  const privateCombo = privateSnap.nodes.find(
    (n) => n.nodeId === 'testid_search-cascader',
  );
  assert.equal(privateCombo?.value, '[redacted]');
  assert.ok(!JSON.stringify(privateSnap).includes('绝密Token'));
});

test('P36b Sample B: 50+ static .sort-caret icons never flood sort stateDigest on 25+ column el-table', async () => {
  const buildWideTable = (updatedOrder) =>
    createMinimalSnapshotDouble((h, body) => {
      const headers = [];
      for (let col = 1; col <= 35; col++) {
        const isTarget = col === 35;
        const label = isTarget ? '更新时间' : `字段${col}`;
        const thClass = [
          `el-table_1_column_${col}`,
          'is-leaf',
          'is-sortable',
          'el-table__cell',
          isTarget && updatedOrder ? updatedOrder : '',
        ]
          .filter(Boolean)
          .join(' ');
        headers.push(
          h(
            'th',
            { classes: thClass },
            h(
              'div',
              { classes: 'cell', text: label },
              h(
                'span',
                { classes: 'caret-wrapper' },
                h('i', {
                  classes: 'sort-caret ascending',
                  rect: { left: 0, top: 0, width: 10, height: 10 },
                }),
                h('i', {
                  classes: 'sort-caret descending',
                  rect: { left: 0, top: 10, width: 10, height: 10 },
                }),
              ),
            ),
          ),
        );
      }
      body.append(
        h(
          'div',
          { classes: 'el-table' },
          h('table', {}, h('thead', {}, h('tr', {}, ...headers)), h('tbody')),
        ),
      );
    });

  const waiter = new WaitAndRecoveryManager();
  const snapDesc = await captureBrowserSnapshot(buildWideTable('descending'), {
    pageId: randomUUID(),
  });
  const snapNone = await captureBrowserSnapshot(buildWideTable(null), {
    pageId: randomUUID(),
  });
  const snapAsc = await captureBrowserSnapshot(buildWideTable('ascending'), {
    pageId: randomUUID(),
  });

  const digests = new Set([
    getSnapshotStateDigest(snapDesc),
    getSnapshotStateDigest(snapNone),
    getSnapshotStateDigest(snapAsc),
  ]);
  assert.equal(
    digests.size,
    3,
    'descending, null, and ascending on column 35 must yield 3 distinct stateDigests despite 70 static .sort-caret icons',
  );

  const fps = new Set([
    waiter.computeFingerprint(snapDesc),
    waiter.computeFingerprint(snapNone),
    waiter.computeFingerprint(snapAsc),
  ]);
  assert.equal(fps.size, 3);
});

test('P36b Sample C: Element Plus 2.1.10 el-checkbox with hardcoded aria-checked="false" reflects selected and stateDigest changes while excluding PRIVATE_CONTROL', async () => {
  const buildCheckboxPage = (checked, privateChecked = false) =>
    createMinimalSnapshotDouble((h, body) => {
      body.append(
        h(
          'label',
          { classes: checked ? 'el-checkbox is-checked' : 'el-checkbox' },
          h(
            'span',
            {
              classes: checked
                ? 'el-checkbox__input is-checked'
                : 'el-checkbox__input',
              attrs: {
                role: 'checkbox',
                'aria-checked': 'false',
                'data-testid': 'ep21-cb-input-span',
              },
            },
            h('span', { classes: 'el-checkbox__inner' }),
            h('input', {
              classes: 'el-checkbox__original',
              type: 'checkbox',
              checked,
              style: { opacity: '0' },
              rect: { left: 0, top: 0, width: 0, height: 0 },
              attrs: { 'data-testid': 'ep21-cb-original' },
            }),
          ),
          h('span', {
            classes: 'el-checkbox__label',
            text: '未处置',
            rect: { left: 580, top: 441, width: 44, height: 12 },
          }),
        ),
      );
      body.append(
        h(
          'label',
          {
            classes: privateChecked ? 'el-checkbox is-checked' : 'el-checkbox',
            attrs: { 'data-sensitive': 'true' },
          },
          h('input', {
            classes: 'el-checkbox__original',
            type: 'checkbox',
            checked: privateChecked,
            style: { opacity: '0' },
            rect: { left: 0, top: 0, width: 0, height: 0 },
          }),
          h('span', { classes: 'el-checkbox__label', text: '敏感开关' }),
        ),
      );
    });

  const waiter = new WaitAndRecoveryManager();
  const unchecked = await captureBrowserSnapshot(buildCheckboxPage(false), {
    pageId: randomUUID(),
  });
  const checked = await captureBrowserSnapshot(buildCheckboxPage(true), {
    pageId: randomUUID(),
  });
  const checkedWithPrivateToggle = await captureBrowserSnapshot(
    buildCheckboxPage(true, true),
    { pageId: randomUUID() },
  );

  const labelUnchecked = unchecked.nodes.find((n) => n.text === '未处置');
  const labelChecked = checked.nodes.find((n) => n.text === '未处置');
  assert.equal(labelUnchecked?.selected, undefined);
  assert.equal(labelChecked?.selected, true);
  assert.equal(
    checked.nodes.find((n) => n.nodeId === 'testid_ep21-cb-input-span')
      ?.selected,
    true,
    'hardcoded aria-checked="false" must not mask .el-checkbox__input.is-checked',
  );
  assert.equal(
    checked.nodes.find((n) => n.nodeId === 'testid_ep21-cb-original')?.selected,
    true,
  );
  assert.notEqual(
    getSnapshotStateDigest(unchecked),
    getSnapshotStateDigest(checked),
  );
  assert.notEqual(
    waiter.computeFingerprint(unchecked),
    waiter.computeFingerprint(checked),
  );
  assert.equal(
    getSnapshotStateDigest(checked),
    getSnapshotStateDigest(checkedWithPrivateToggle),
    'PRIVATE_CONTROL checkboxes must be skipped in stateDigest',
  );
});

test('P36b Sample A executor click: redirects multi-select leaf .el-cascader-node to embedded .el-checkbox while preserving non-leaf expansion, disabled checkbox, and single-select leaf clicks', async (t) => {
  const cases = [
    {
      name: 'leaf with visible enabled .el-checkbox redirects to .el-checkbox',
      liClasses: 'el-cascader-node',
      liAttrs: {
        role: 'menuitem',
        'aria-haspopup': 'false',
        'data-testid': 'cas-item',
      },
      hasPostfix: false,
      checkbox: { classes: 'el-checkbox', disabledInput: false },
      expectCheckboxClick: true,
    },
    {
      name: 'non-leaf with aria-haspopup="true" keeps clicking <li>',
      liClasses: 'el-cascader-node',
      liAttrs: {
        role: 'menuitem',
        'aria-haspopup': 'true',
        'data-testid': 'cas-item',
      },
      hasPostfix: false,
      checkbox: { classes: 'el-checkbox', disabledInput: false },
      expectCheckboxClick: false,
    },
    {
      name: 'non-leaf with .el-cascader-node__postfix keeps clicking <li>',
      liClasses: 'el-cascader-node',
      liAttrs: {
        role: 'menuitem',
        'aria-haspopup': 'false',
        'data-testid': 'cas-item',
      },
      hasPostfix: true,
      checkbox: { classes: 'el-checkbox', disabledInput: false },
      expectCheckboxClick: false,
    },
    {
      name: 'leaf with disabled .el-checkbox keeps clicking <li>',
      liClasses: 'el-cascader-node',
      liAttrs: {
        role: 'menuitem',
        'aria-haspopup': 'false',
        'data-testid': 'cas-item',
      },
      hasPostfix: false,
      checkbox: { classes: 'el-checkbox is-disabled', disabledInput: true },
      expectCheckboxClick: false,
    },
    {
      name: 'single-select leaf without .el-checkbox keeps clicking <li>',
      liClasses: 'el-cascader-node',
      liAttrs: {
        role: 'menuitem',
        'aria-haspopup': 'false',
        'data-testid': 'cas-item',
      },
      hasPostfix: false,
      checkbox: null,
      expectCheckboxClick: false,
    },
  ];

  for (const spec of cases) {
    await t.test(spec.name, async (st) => {
      let liEl;
      let cbEl = null;
      const doublePage = createMinimalSnapshotDouble((h, body) => {
        const children = [];
        if (spec.checkbox) {
          cbEl = h(
            'label',
            {
              classes: spec.checkbox.classes,
              rect: { left: 16, top: 10, width: 14, height: 14 },
            },
            h(
              'span',
              {
                classes: spec.checkbox.disabledInput
                  ? 'el-checkbox__input is-disabled'
                  : 'el-checkbox__input',
                rect: { left: 16, top: 10, width: 14, height: 14 },
              },
              h('span', {
                classes: 'el-checkbox__inner',
                rect: { left: 16, top: 10, width: 14, height: 14 },
              }),
              h('input', {
                classes: 'el-checkbox__original',
                type: 'checkbox',
                disabled: spec.checkbox.disabledInput,
                style: { opacity: '0' },
                rect: { left: 0, top: 0, width: 0, height: 0 },
              }),
            ),
          );
          children.push(cbEl);
        }
        children.push(
          h('span', { classes: 'el-cascader-node__label', text: '操作人' }),
        );
        if (spec.hasPostfix) {
          children.push(
            h('i', {
              classes: 'el-icon arrow-right el-cascader-node__postfix',
              text: '›',
            }),
          );
        }
        liEl = h(
          'li',
          {
            classes: spec.liClasses,
            attrs: spec.liAttrs,
            rect: { left: 10, top: 10, width: 180, height: 34 },
          },
          ...children,
        );
        body.append(
          h(
            'div',
            { classes: 'el-popper el-cascader__dropdown' },
            h(
              'div',
              { classes: 'el-cascader-panel' },
              h('ul', { classes: 'el-cascader-menu__list' }, liEl),
            ),
          ),
        );
      });

      const clicks = [];
      const disposed = [];
      const evalCtx = createContext({
        window: { getComputedStyle: (el) => el.style },
      });

      class ElHandle {
        constructor(value, tagLabel) {
          this.value = value;
          this.tagLabel = tagLabel;
        }
        async evaluate(fn, arg) {
          return runInContext(`(${fn})`, evalCtx)(
            this.value,
            arg instanceof ElHandle ? arg.value : arg,
          );
        }
        async evaluateHandle(fn, arg) {
          const out = await this.evaluate(fn, arg);
          const label =
            out === cbEl ? 'checkbox' : out === liEl ? 'li' : 'other';
          return new ElHandle(out, label);
        }
        asElement() {
          return this.value && typeof this.value.matches === 'function'
            ? this
            : null;
        }
        async isVisible() {
          return true;
        }
        async isEnabled() {
          return true;
        }
        async getAttribute(name) {
          return this.value?.getAttribute?.(name) ?? null;
        }
        async click() {
          clicks.push(this.tagLabel);
        }
        async dispose() {
          disposed.push(this.tagLabel);
        }
      }

      const rawFrame = doublePage.mainFrame();
      const liHandle = new ElHandle(liEl, 'li');
      const node = {
        nodeId: 'testid_cas-item',
        frameId: 'main',
        role: 'menuitem',
        name: '操作人',
        text: '操作人',
        visible: true,
        enabled: true,
        bounds: { left: 10, top: 10, width: 180, height: 34 },
      };
      const locator = () => ({
        evaluateAll: async (fn) => fn([liEl], liEl),
        count: async () => 1,
        nth: () => locator(),
      });
      const frame = {
        url: () => 'https://fixture.test/p36b',
        name: () => '',
        page: () => page,
        isDetached: () => false,
        locator,
        getByRole: locator,
        getByLabel: locator,
        getByPlaceholder: locator,
        getByText: locator,
        async evaluateHandle(fn, args) {
          if (args) {
            return rawFrame.evaluateHandle(fn, args);
          }
          return {
            value: { changed: () => false, enterButton: () => null, stop() {} },
            evaluate: async (inspect) =>
              inspect({
                changed: () => false,
                enterButton: () => null,
                stop() {},
              }),
            dispose: async () => {},
          };
        },
      };
      const origEval = frame.evaluateHandle.bind(frame);
      frame.evaluateHandle = async (fn, args) => {
        if (args) {
          return {
            value: {
              results: [node],
              truncated: false,
              modalBlocksSubframes: false,
              byNodeId: new Map([[node.nodeId, liEl]]),
            },
            evaluate: async (inspect, handle) =>
              inspect(
                {
                  results: [node],
                  truncated: false,
                  modalBlocksSubframes: false,
                  byNodeId: new Map([[node.nodeId, liEl]]),
                },
                handle?.value,
              ),
            evaluateHandle: async (inspect, id) => {
              const found = inspect(
                { byNodeId: new Map([[node.nodeId, liEl]]) },
                id,
              );
              return found === liEl ? liHandle : new ElHandle(null, 'null');
            },
            dispose: async () => {},
          };
        }
        return origEval(fn, args);
      };

      const context = new EventEmitter();
      context.close = async () => context.emit('close');
      const page = Object.assign(new EventEmitter(), {
        url: () => 'https://fixture.test/p36b',
        context: () => context,
        title: async () => 'P36b Click Double',
        viewportSize: () => ({ width: 1280, height: 720 }),
        frames: () => [frame],
        mainFrame: () => frame,
        isClosed: () => false,
        async evaluateHandle() {
          return {
            evaluate: async (fn) =>
              String(fn).includes('stop')
                ? undefined
                : { structural: 0, lastAt: 0, now: 1000, sameDocument: true },
            dispose: async () => {},
          };
        },
        async evaluate(fn, handle) {
          return fn(handle?.value);
        },
      });
      context.pages = () => [page];

      const session = new BrowserSessionImpl(
        randomUUID(),
        {
          projectId: randomUUID(),
          runId: randomUUID(),
          taskId: randomUUID(),
          allowedOrigins: ['https://fixture.test'],
          mode: 'non_submitting',
        },
        context,
        page,
        randomUUID(),
      );
      st.after(() => session.close());

      const snap = await session.getSnapshot({ forceFresh: true });
      const res = await session.executeTool({
        name: 'click',
        args: {
          target: {
            pageId: snap.pageId,
            frameId: 'main',
            snapshotId: snap.snapshotId,
            nodeId: node.nodeId,
          },
        },
      });
      assert.equal(res.status, 'succeeded', JSON.stringify(res));
      assert.deepEqual(
        clicks,
        [spec.expectCheckboxClick ? 'checkbox' : 'li'],
        `unexpected click target for case: ${spec.name}`,
      );
      if (spec.expectCheckboxClick) {
        assert.ok(
          disposed.includes('checkbox'),
          'redirected checkbox handle must be disposed after click',
        );
      }
    });
  }
});
