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
