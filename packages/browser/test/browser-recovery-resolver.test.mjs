import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  BrowserManager,
  PolicyInterceptor,
  STABLE_REASON_CODES,
  SessionRecorder,
  ToolExecutor,
  WaitAndRecoveryManager,
  captureBrowserSnapshot,
  resolveTarget,
} from '../dist/index.js';

function sessionOptions(extra = {}) {
  return {
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins: ['http://app.example.test'],
    mode: 'non_submitting',
    ...extra,
  };
}

function createFakePage({
  url = 'http://app.example.test/start',
  title = 'Start',
  browser = null,
  onScreenshot,
  onTitle,
  onEvaluateHandle,
} = {}) {
  const emitter = new EventEmitter();
  let closed = false;
  const contextObj = {
    browser: () => browser,
  };
  const mainFrame = {
    url: () => url,
    name: () => '',
    parentFrame: () => null,
    page: () => page,
    evaluateHandle: async (fn) => {
      if (onEvaluateHandle) return onEvaluateHandle(fn, page);
      if (fn.toString().includes('MutationObserver')) {
        return {
          evaluate: async () => ({}),
          evaluateHandle: async () => ({
            asElement: () => null,
            dispose: async () => {},
          }),
          dispose: async () => {},
        };
      }
      return {
        evaluate: async () => ({ results: [], truncated: false }),
        dispose: async () => {},
      };
    },
  };
  const page = {
    url: () => url,
    isClosed: () => closed,
    context: () => contextObj,
    mainFrame: () => mainFrame,
    frames: () => [mainFrame],
    viewportSize: () => ({ width: 1280, height: 720 }),
    title: async () => (onTitle ? onTitle(page) : title),
    screenshot: async (opts) => {
      if (onScreenshot) return onScreenshot(opts, page);
      return Buffer.from('png');
    },
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    once: emitter.once.bind(emitter),
    emit: emitter.emit.bind(emitter),
    close: async () => {
      closed = true;
      emitter.emit('close');
    },
    _setClosed(value, { emitEvent = true } = {}) {
      closed = value;
      if (value && emitEvent) emitter.emit('close');
    },
  };
  return page;
}

function createFakeBrowser({
  id = randomUUID(),
  failNewContext = null,
  failNewPage = null,
  connectedInitially = true,
} = {}) {
  const emitter = new EventEmitter();
  let connected = connectedInitially;
  let closeCalls = 0;
  let contextCalls = 0;
  let closedContextCount = 0;

  const browser = {
    id,
    isConnected: () => connected,
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
    close: async () => {
      closeCalls++;
      const wasConnected = connected;
      connected = false;
      if (wasConnected) emitter.emit('disconnected');
    },
    newContext: async () => {
      contextCalls++;
      if (failNewContext) {
        const err = failNewContext(contextCalls, browser);
        if (err) throw err;
      }
      if (!connected) {
        throw new Error('Target page, context or browser has been closed');
      }
      const ctxEmitter = new EventEmitter();
      let ctxClosed = false;
      const ctx = {
        browser: () => browser,
        on: ctxEmitter.on.bind(ctxEmitter),
        once: ctxEmitter.once.bind(ctxEmitter),
        off: ctxEmitter.off.bind(ctxEmitter),
        isClosed: () => ctxClosed,
        newPage: async () => {
          if (failNewPage) {
            const err = failNewPage(contextCalls, browser);
            if (err) throw err;
          }
          if (!connected || ctxClosed) {
            throw new Error('Target page, context or browser has been closed');
          }
          return createFakePage({ browser });
        },
        close: async () => {
          if (!ctxClosed) {
            ctxClosed = true;
            closedContextCount++;
            ctxEmitter.emit('close');
          }
        },
      };
      return ctx;
    },
    _disconnect({ emitEvent = true } = {}) {
      connected = false;
      if (emitEvent) emitter.emit('disconnected');
    },
    get _stats() {
      return { closeCalls, contextCalls, closedContextCount };
    },
  };
  return browser;
}

function makeSnapshot(pageId, extra = {}) {
  return {
    snapshotId: randomUUID(),
    pageId,
    frameIds: ['main'],
    displayUrl: 'http://app.example.test/start',
    title: 'Start',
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
    ...extra,
  };
}

test('BrowserManager tracks idle/starting/connected/disconnected health, deduplicates concurrent launches, and heals on disconnected event', async () => {
  let launches = 0;
  let releaseFirstLaunch;
  const b1 = createFakeBrowser({ id: 'b1' });
  const b2 = createFakeBrowser({ id: 'b2' });

  const manager = new BrowserManager({
    launchBrowser: async () => {
      launches++;
      if (launches === 1) {
        await new Promise((resolve) => {
          releaseFirstLaunch = resolve;
        });
        return b1;
      }
      return b2;
    },
  });

  // 1. Idle state before first launch.
  assert.equal(manager.isBrowserConnected(), false);
  assert.deepEqual(manager.getBrowserHealth(), {
    status: 'idle',
    connected: false,
    hasBrowser: false,
    lastDisconnectedAt: null,
  });

  // 2. 25 concurrent callers share a single launch flight.
  const pending = Array.from({ length: 25 }, () =>
    manager.createSession(sessionOptions()),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(launches, 1);
  assert.equal(manager.getBrowserHealth().status, 'starting');

  releaseFirstLaunch();
  const sessions = await Promise.all(pending);
  assert.equal(sessions.length, 25);
  assert.equal(launches, 1);
  assert.equal(manager.isBrowserConnected(), true);
  assert.deepEqual(manager.getBrowserHealth(), {
    status: 'connected',
    connected: true,
    hasBrowser: true,
    lastDisconnectedAt: null,
  });

  // 3. Unexpected disconnected event evicts singleton and records lastDisconnectedAt.
  b1._disconnect({ emitEvent: true });
  assert.equal(manager.isBrowserConnected(), false);
  const afterDisconnect = manager.getBrowserHealth();
  assert.equal(afterDisconnect.status, 'idle');
  assert.equal(afterDisconnect.hasBrowser, false);
  assert.ok(afterDisconnect.lastDisconnectedAt);

  // 4. Next createSession launches fresh browser and clears lastDisconnectedAt.
  const recovered = await manager.createSession(sessionOptions());
  assert.equal(launches, 2);
  assert.equal(recovered.getContext().browser(), b2);
  assert.equal(manager.isBrowserConnected(), true);
  assert.equal(manager.getBrowserHealth().lastDisconnectedAt, null);

  // 5. Silent disconnect (without event) surfaces status='disconnected' and resetDisconnectedBrowser() clears it.
  b2._disconnect({ emitEvent: false });
  assert.equal(manager.isBrowserConnected(), false);
  const silentHealth = manager.getBrowserHealth();
  assert.equal(silentHealth.status, 'disconnected');
  assert.equal(silentHealth.connected, false);
  assert.equal(silentHealth.hasBrowser, true);
  assert.equal(manager.resetDisconnectedBrowser(), true);
  assert.equal(manager.resetDisconnectedBrowser(), false);
  assert.equal(manager.getBrowserHealth().status, 'idle');

  await manager.close();
});

test('BrowserManager.createSession retries once when newContext or initial newPage hits browser disconnect, deduplicating 25 concurrent callers', async () => {
  let launches = 0;
  const b1 = createFakeBrowser({
    id: 'b1-dying',
    failNewContext: (_count, browser) => {
      browser._disconnect({ emitEvent: false });
      return new Error(
        'browser.newContext: Target page, context or browser has been closed',
      );
    },
  });
  const b2 = createFakeBrowser({ id: 'b2-healthy' });

  const manager = new BrowserManager({
    launchBrowser: async () => {
      launches++;
      return launches === 1 ? b1 : b2;
    },
  });

  // 25 concurrent callers all hit the dead b1 and must share ONE relaunch (b2).
  const sessions = await Promise.all(
    Array.from({ length: 25 }, () => manager.createSession(sessionOptions())),
  );
  assert.equal(sessions.length, 25);
  assert.equal(launches, 2, 'must launch b1 then deduplicated b2 only once');
  assert.ok(sessions.every((s) => s.getContext().browser() === b2));
  assert.equal(manager.isBrowserConnected(), true);

  // Late disconnected event from stale b1 must never evict healthy b2.
  b1.emit('disconnected');
  assert.equal(manager.isBrowserConnected(), true);
  assert.equal(manager.getBrowserHealth().status, 'connected');
  await manager.close();

  // Also test retry when context.newPage() fails on browser crash, ensuring failed context is closed.
  let pageLaunches = 0;
  const b3 = createFakeBrowser({
    id: 'b3-newpage-crash',
    failNewPage: (_count, browser) => {
      browser._disconnect({ emitEvent: false });
      return new Error(
        'browserContext.newPage: Target page, context or browser has been closed',
      );
    },
  });
  const b4 = createFakeBrowser({ id: 'b4-healthy' });
  const manager2 = new BrowserManager({
    launchBrowser: async () => {
      pageLaunches++;
      return pageLaunches === 1 ? b3 : b4;
    },
  });
  const recovered = await manager2.createSession(sessionOptions());
  assert.equal(pageLaunches, 2);
  assert.equal(b3._stats.closedContextCount, 1);
  assert.equal(recovered.getContext().browser(), b4);
  await manager2.close();
});

test('BrowserManager.createSession retries at most once on repeated crashes and never retries non-disconnect errors', async () => {
  let crashLaunches = 0;
  const crashManager = new BrowserManager({
    launchBrowser: async () => {
      crashLaunches++;
      return createFakeBrowser({
        failNewContext: (_count, browser) => {
          browser._disconnect({ emitEvent: false });
          return new Error('Browser has been closed');
        },
      });
    },
  });

  await assert.rejects(
    () => crashManager.createSession(sessionOptions()),
    /Browser has been closed/,
  );
  assert.equal(crashLaunches, 2, 'retries at most once');
  assert.equal(
    crashManager.getBrowserHealth().hasBrowser,
    false,
    'evicts dead browser after exhausting retry',
  );

  let nonDisconnectLaunches = 0;
  const healthyBrowser = createFakeBrowser({
    failNewContext: () => new Error('Invalid timezoneId option'),
  });
  const nonDisconnectManager = new BrowserManager({
    launchBrowser: async () => {
      nonDisconnectLaunches++;
      return healthyBrowser;
    },
  });

  await assert.rejects(
    () => nonDisconnectManager.createSession(sessionOptions()),
    /Invalid timezoneId option/,
  );
  assert.equal(
    nonDisconnectLaunches,
    1,
    'must not relaunch on non-disconnect error',
  );
  assert.equal(nonDisconnectManager.isBrowserConnected(), true);
  await nonDisconnectManager.close();
});

test('ToolExecutor observe and capture return BROWSER_UNAVAILABLE when browser disconnects or all pages close, while preserving TARGET_NOT_FOUND for closed secondary pageId', async () => {
  const executor = new ToolExecutor();
  const policy = new PolicyInterceptor({
    mode: 'non_submitting',
    allowedOrigins: ['http://app.example.test'],
  });
  const makeRecorder = () =>
    new SessionRecorder({
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
    });
  const waiter = new WaitAndRecoveryManager();

  // Case 1: Underlying browser disconnected (even before page.isClosed flips, and when currentSnapshot is null).
  const deadBrowser = createFakeBrowser({ connectedInitially: false });
  const tab1Id = randomUUID();
  const closedTab2Id = randomUUID();
  const deadPage = createFakePage({ browser: deadBrowser });

  for (const call of [
    { name: 'observe', args: {} },
    { name: 'observe', args: { pageId: tab1Id } },
    { name: 'observe', args: { pageId: closedTab2Id } },
    { name: 'capture', args: { pageId: tab1Id, reason: 'evidence' } },
    { name: 'capture', args: { pageId: closedTab2Id, reason: 'evidence' } },
  ]) {
    const { result, snapshot } = await executor.execute(call, {
      page: deadPage,
      pageId: tab1Id,
      getPage: (id) => (id === tab1Id ? deadPage : undefined),
      stateVersion: 4,
      currentSnapshot: null,
      policy,
      recorder: makeRecorder(),
      waiter,
      reconcileActivePage: () => ({ pageId: tab1Id, page: deadPage }),
    });
    assert.equal(result.status, 'failed', `${call.name} should fail`);
    assert.equal(
      result.reasonCode,
      STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
      `${call.name} must return BROWSER_UNAVAILABLE on disconnected browser`,
    );
    assert.equal(snapshot.stateVersion, 4);
  }

  // Case 2: Browser connected, but all pages are closed (reconcileActivePage() === null).
  const liveBrowser = createFakeBrowser({ connectedInitially: true });
  const closedMain = createFakePage({ browser: liveBrowser });
  closedMain._setClosed(true);

  for (const call of [
    { name: 'observe', args: {} },
    { name: 'observe', args: { pageId: tab1Id } },
    { name: 'capture', args: { pageId: tab1Id, reason: 'evidence' } },
  ]) {
    const { result } = await executor.execute(call, {
      page: closedMain,
      pageId: tab1Id,
      getPage: () => undefined,
      stateVersion: 2,
      currentSnapshot: null,
      policy,
      recorder: makeRecorder(),
      waiter,
      reconcileActivePage: () => null,
    });
    assert.equal(result.status, 'failed');
    assert.equal(
      result.reasonCode,
      STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
      `${call.name} must return BROWSER_UNAVAILABLE when zero live pages remain`,
    );
  }

  // Case 3: Browser connected AND active page alive, explicit closed/missing secondary pageId -> TARGET_NOT_FOUND.
  const liveMain = createFakePage({ browser: liveBrowser });
  const closedSecondary = createFakePage({ browser: liveBrowser });
  closedSecondary._setClosed(true);
  const baseline = makeSnapshot(tab1Id);

  for (const call of [
    { name: 'observe', args: { pageId: closedTab2Id } },
    { name: 'capture', args: { pageId: closedTab2Id, reason: 'evidence' } },
  ]) {
    const { result } = await executor.execute(call, {
      page: liveMain,
      pageId: tab1Id,
      getPage: (id) =>
        id === tab1Id
          ? liveMain
          : id === closedTab2Id
            ? closedSecondary
            : undefined,
      stateVersion: 1,
      currentSnapshot: baseline,
      policy,
      recorder: makeRecorder(),
      waiter,
      reconcileActivePage: () => ({ pageId: tab1Id, page: liveMain }),
    });
    assert.equal(result.status, 'failed');
    assert.equal(
      result.reasonCode,
      STABLE_REASON_CODES.TARGET_NOT_FOUND,
      `${call.name} on closed secondary tab while active page is live must keep TARGET_NOT_FOUND`,
    );
  }

  // Case 4: Pure Node mock without page.context() still works defensively.
  const bareMockPage = {
    url: () => 'http://app.example.test/start',
    isClosed: () => true,
    viewportSize: () => ({ width: 1280, height: 720 }),
  };
  const { result: bareRes } = await executor.execute(
    { name: 'observe', args: {} },
    {
      page: bareMockPage,
      pageId: tab1Id,
      stateVersion: 1,
      currentSnapshot: null,
      policy,
      recorder: makeRecorder(),
      waiter,
    },
  );
  assert.equal(bareRes.status, 'failed');
  assert.equal(bareRes.reasonCode, STABLE_REASON_CODES.BROWSER_UNAVAILABLE);

  // Case 5: Mid-execution TargetClosedError during capture/observe maps to BROWSER_UNAVAILABLE,
  // and respects AbortSignal -> USER_CANCELLED.
  const crashMidCaptureBrowser = createFakeBrowser({
    connectedInitially: true,
  });
  const crashMidCapturePage = createFakePage({
    browser: crashMidCaptureBrowser,
    onScreenshot: async () => {
      crashMidCaptureBrowser._disconnect({ emitEvent: true });
      throw new Error(
        'page.screenshot: Target page, context or browser has been closed',
      );
    },
  });
  const captureRecorder = makeRecorder();
  const { result: midCaptureRes } = await executor.execute(
    { name: 'capture', args: { pageId: tab1Id, reason: 'evidence' } },
    {
      page: crashMidCapturePage,
      pageId: tab1Id,
      getPage: (id) => (id === tab1Id ? crashMidCapturePage : undefined),
      stateVersion: 1,
      currentSnapshot: baseline,
      policy,
      recorder: captureRecorder,
      captureScreenshot: (page) => captureRecorder.captureScreenshot(page),
      waiter,
      reconcileActivePage: () => null,
    },
  );
  assert.equal(midCaptureRes.status, 'failed');
  assert.equal(
    midCaptureRes.reasonCode,
    STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );

  const crashMidObserveBrowser = createFakeBrowser({
    connectedInitially: true,
  });
  const crashMidObservePage = createFakePage({
    browser: crashMidObserveBrowser,
    onTitle: async (page) => {
      crashMidObserveBrowser._disconnect({ emitEvent: true });
      page._setClosed(true);
      throw new Error('Target page, context or browser has been closed');
    },
  });
  const { result: midObserveRes } = await executor.execute(
    { name: 'observe', args: {} },
    {
      page: crashMidObservePage,
      pageId: tab1Id,
      getPage: (id) => (id === tab1Id ? crashMidObservePage : undefined),
      stateVersion: 1,
      currentSnapshot: baseline,
      policy,
      recorder: makeRecorder(),
      waiter,
      reconcileActivePage: () =>
        crashMidObservePage.isClosed()
          ? null
          : { pageId: tab1Id, page: crashMidObservePage },
    },
  );
  assert.equal(midObserveRes.status, 'failed');
  assert.equal(
    midObserveRes.reasonCode,
    STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );

  const ac = new AbortController();
  const abortCapturePage = createFakePage({
    browser: createFakeBrowser({ connectedInitially: true }),
    onScreenshot: async () => {
      ac.abort();
      throw new Error(
        'page.screenshot: Target page, context or browser has been closed',
      );
    },
  });
  const abortRecorder = makeRecorder();
  const { result: abortedRes } = await executor.execute(
    { name: 'capture', args: { pageId: tab1Id, reason: 'evidence' } },
    {
      page: abortCapturePage,
      pageId: tab1Id,
      getPage: (id) => (id === tab1Id ? abortCapturePage : undefined),
      stateVersion: 1,
      currentSnapshot: baseline,
      policy,
      recorder: abortRecorder,
      captureScreenshot: (page) => abortRecorder.captureScreenshot(page),
      waiter,
      signal: ac.signal,
    },
  );
  assert.equal(abortedRes.status, 'cancelled');
  assert.equal(abortedRes.reasonCode, STABLE_REASON_CODES.USER_CANCELLED);
});

test('resolveTarget maps role=textarea to ARIA textbox, includes label/placeholder/textarea[name=...] strategies, and pins bare textarea via frame.locator("textarea")', async () => {
  function makeMockLocator(
    matches,
    tag,
    pinnedHandle = null,
    allElements = [],
  ) {
    const handle = pinnedHandle ?? {
      isVisible: async () => true,
      isEnabled: async () => true,
      dispose: async () => {},
      evaluate: async () => true,
      tag,
    };
    const loc = {
      count: async () => (matches ? Math.max(1, allElements.length) : 0),
      elementHandle: async () => (matches ? handle : null),
      isVisible: async () => true,
      isEnabled: async () => true,
      evaluateAll: async (fn, target) =>
        fn(
          matches ? (allElements.length ? allElements : [handle]) : [],
          target,
        ),
      nth: (index) => ({
        ...loc,
        count: async () => (matches ? 1 : 0),
        elementHandle: async () =>
          matches ? (allElements[index] ?? handle) : null,
      }),
    };
    return loc;
  }

  for (const activeStrategy of [
    'role_textbox',
    'label',
    'placeholder',
    'textarea_name',
    'pinned_bare_textarea',
  ]) {
    const calls = [];
    const isBare = activeStrategy === 'pinned_bare_textarea';
    const node = {
      nodeId: 'main_node_60',
      frameId: 'main',
      role: 'textarea',
      name: isBare ? 'textarea_60' : '配置说明',
      text: '',
      visible: true,
      enabled: true,
      bounds: { left: 10, top: 10, width: 200, height: 80 },
    };
    const pinnedElement = {
      isConnected: true,
      tagName: 'TEXTAREA',
      isVisible: async () => true,
      isEnabled: async () => true,
      dispose: async () => {},
      evaluate: async (fn) => fn(pinnedElement),
      asElement: () => pinnedElement,
    };
    const otherTextarea = {
      isConnected: true,
      tagName: 'TEXTAREA',
    };
    const witness = {
      changed: () => false,
      targetUnchanged: () => true,
      stop: () => {},
    };
    const byNodeId = new Map(isBare ? [['main_node_60', pinnedElement]] : []);
    const page = {
      url: () => 'http://app.example.test/form',
      title: async () => 'Form',
      viewportSize: () => ({ width: 1280, height: 720 }),
      name: () => '',
      parentFrame: () => null,
      mainFrame: () => page,
      frames: () => [page],
      evaluateHandle: async () => ({
        evaluate: async (fn, arg) =>
          fn(
            Object.assign(
              { results: [node], truncated: false, byNodeId },
              witness,
            ),
            arg,
          ),
        evaluateHandle: async (fn, arg) => {
          const val = fn({ byNodeId }, arg);
          return {
            asElement: () => (val ? val : null),
            dispose: async () => {},
          };
        },
        dispose: async () => {},
      }),
      getByRole: (role, opts) => {
        calls.push(['getByRole', role, opts]);
        assert.notEqual(
          role,
          'textarea',
          'must map textarea to valid ARIA role textbox',
        );
        return makeMockLocator(
          activeStrategy === 'role_textbox' && role === 'textbox',
          'role_textbox',
        );
      },
      getByLabel: (label, opts) => {
        calls.push(['getByLabel', label, opts]);
        return makeMockLocator(activeStrategy === 'label', 'label');
      },
      getByPlaceholder: (ph, opts) => {
        calls.push(['getByPlaceholder', ph, opts]);
        return makeMockLocator(activeStrategy === 'placeholder', 'placeholder');
      },
      locator: (selector) => {
        calls.push(['locator', selector]);
        if (
          activeStrategy === 'pinned_bare_textarea' &&
          selector === 'textarea'
        ) {
          return makeMockLocator(true, 'textarea_tag', pinnedElement, [
            otherTextarea,
            pinnedElement,
          ]);
        }
        return makeMockLocator(
          activeStrategy === 'textarea_name' &&
            selector === 'textarea[name="配置说明"]',
          'textarea_name',
        );
      },
      getByText: (text, opts) => {
        calls.push(['getByText', text, opts]);
        return makeMockLocator(false, 'text');
      },
    };
    const snapshot = await captureBrowserSnapshot(page, {
      pageId: randomUUID(),
    });

    const resolved = await resolveTarget(
      page,
      {
        snapshotId: snapshot.snapshotId,
        pageId: snapshot.pageId,
        nodeId: 'main_node_60',
        frameId: 'main',
      },
      snapshot,
    );
    assert.equal(
      resolved.status,
      'resolved',
      `expected textarea to resolve via ${activeStrategy}, got ${JSON.stringify(resolved)}`,
    );
    assert.ok(
      calls.some(([fn, arg]) => fn === 'getByRole' && arg === 'textbox'),
      'expected getByRole("textbox") to be attempted',
    );
    if (activeStrategy === 'textarea_name') {
      assert.ok(
        calls.some(
          ([fn, arg]) =>
            fn === 'locator' && arg === 'textarea[name="配置说明"]',
        ),
      );
    }
    if (activeStrategy === 'pinned_bare_textarea') {
      assert.ok(
        calls.some(([fn, arg]) => fn === 'locator' && arg === 'textarea'),
        'expected pinnedLocatorFor to locate bare textarea via frame.locator("textarea")',
      );
    }
  }
});

test('review: a session-local error that only reads like a disconnect never closes the shared live Chromium', async () => {
  let launches = 0;
  const shared = createFakeBrowser({
    id: 'shared-live',
    // Auth-state seeding navigates a page; a redirect during page.evaluate
    // raises this message although Chromium itself is fine.
    failNewPage: (count) =>
      count >= 2
        ? new Error(
            'page.evaluate: Execution context was destroyed, most likely because of a navigation',
          )
        : null,
  });
  const manager = new BrowserManager({
    launchBrowser: async () => {
      launches++;
      return shared;
    },
  });
  const running = await manager.createSession(sessionOptions());
  await assert.rejects(
    () => manager.createSession(sessionOptions()),
    /Execution context was destroyed/,
  );
  assert.equal(launches, 1, 'no relaunch for a live browser');
  assert.equal(shared._stats.closeCalls, 0, 'the shared browser stays open');
  assert.equal(manager.isBrowserConnected(), true);
  assert.equal(running.getContext().browser().isConnected(), true);
  assert.equal(
    shared._stats.closedContextCount,
    2,
    'each failed attempt closes only its own context',
  );
  await manager.close();
});

test('SessionRecorder downgrades oversized full-page captures to the viewport and annotates the artifact', async () => {
  const recorder = new SessionRecorder({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
  });
  const screenshotCalls = [];
  const page = {
    async evaluate() {
      return { width: 1440, height: 24000, viewportHeight: 900 };
    },
    async screenshot(options) {
      screenshotCalls.push(options);
      return Buffer.from('viewport-image');
    },
  };
  const artifact = await recorder.captureScreenshot(page);
  assert.equal(screenshotCalls.length, 1);
  assert.equal(screenshotCalls[0].fullPage, false);
  assert.equal(artifact.status, 'degraded');
  assert.match(artifact.error, /FULL_PAGE_SCREENSHOT_DOWNGRADED/);
  assert.equal(artifact.bytes, Buffer.byteLength('viewport-image'));
});

test('a live browser screenshot failure is CAPTURE_FAILED, not BROWSER_UNAVAILABLE', async () => {
  const browser = createFakeBrowser({ connectedInitially: true });
  const page = createFakePage({ browser });
  const recorder = new SessionRecorder({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
  });
  const pageId = randomUUID();
  const { result } = await new ToolExecutor().execute(
    { name: 'capture', args: { pageId, reason: 'evidence' } },
    {
      page,
      pageId,
      getPage: () => page,
      stateVersion: 1,
      currentSnapshot: makeSnapshot(pageId),
      policy: new PolicyInterceptor({
        mode: 'non_submitting',
        allowedOrigins: ['http://app.example.test'],
      }),
      recorder,
      captureScreenshot: async () => {
        throw new Error('native screenshot failure');
      },
      waiter: new WaitAndRecoveryManager(),
    },
  );
  assert.equal(browser.isConnected(), true);
  assert.equal(page.isClosed(), false);
  assert.equal(result.status, 'failed');
  assert.equal(result.reasonCode, STABLE_REASON_CODES.CAPTURE_FAILED);
});
