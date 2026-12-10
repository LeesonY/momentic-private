import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
  BrowserSessionImpl,
  SCREENSHOT_CAPTURE_TIMEOUT_MS,
  SessionRecorder,
  STABLE_REASON_CODES,
  isPreDispatchVersionConflict,
  markPreDispatchVersionConflict,
} from '../dist/index.js';

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52,
]);

function makeIds() {
  return {
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
  };
}

test('P36 4a: hung dimension probe times out in ~1s, degrades to viewport with animations disabled', async () => {
  const recorder = new SessionRecorder(makeIds());
  const screenshotCalls = [];
  const browser = { isConnected: () => true };
  const page = {
    isClosed: () => false,
    context: () => ({ browser: () => browser }),
    evaluate: () => new Promise(() => {}),
    screenshot: async (options) => {
      screenshotCalls.push({ ...options });
      return VALID_PNG_BYTES;
    },
  };

  const startedAt = Date.now();
  const artifact = await recorder.captureScreenshot(page, {
    fullPage: true,
    timeout: 9_500,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.ok(
    elapsedMs >= 900 && elapsedMs < 3_500,
    `expected dimension probe timeout around 1000ms, got ${elapsedMs}ms`,
  );
  assert.equal(screenshotCalls.length, 1);
  assert.equal(screenshotCalls[0].fullPage, false);
  assert.equal(screenshotCalls[0].animations, 'disabled');
  assert.equal(screenshotCalls[0].caret, 'initial');
  assert.equal(artifact.status, 'degraded');
  assert.match(artifact.error ?? '', /FULL_PAGE_SCREENSHOT_DOWNGRADED/);
  assert.equal(artifact.bytes, VALID_PNG_BYTES.length);
});

test('P36 4a: tightened 8000px/16Mpx cap and 0.45 fullPage budget ratio', async () => {
  const recorder = new SessionRecorder(makeIds());
  const browser = { isConnected: () => true };

  // 8001px exceeds the tightened 8000px cap -> immediate viewport capture.
  const tallCalls = [];
  const tallPage = {
    isClosed: () => false,
    context: () => ({ browser: () => browser }),
    evaluate: async () => ({ width: 1280, height: 8001 }),
    screenshot: async (options) => {
      tallCalls.push({ ...options });
      return VALID_PNG_BYTES;
    },
  };
  const tallArtifact = await recorder.captureScreenshot(tallPage, {
    fullPage: true,
    timeout: 9_500,
  });
  assert.equal(tallCalls.length, 1);
  assert.equal(tallCalls[0].fullPage, false);
  assert.equal(tallCalls[0].animations, 'disabled');
  assert.equal(tallArtifact.status, 'degraded');
  assert.match(tallArtifact.error ?? '', /FULL_PAGE_SCREENSHOT_DOWNGRADED/);

  // 1280x3200 stays within cap -> fullPage gets ~45% of budget.
  const normalCalls = [];
  const normalPage = {
    isClosed: () => false,
    context: () => ({ browser: () => browser }),
    evaluate: async () => ({ width: 1280, height: 3200 }),
    screenshot: async (options) => {
      normalCalls.push({ ...options });
      if (options.fullPage) throw new Error('fullPage timeout');
      return VALID_PNG_BYTES;
    },
  };
  const normalArtifact = await recorder.captureScreenshot(normalPage, {
    fullPage: true,
    timeout: 10_000,
  });
  assert.equal(normalCalls.length, 2);
  assert.equal(normalCalls[0].fullPage, true);
  assert.ok(
    normalCalls[0].timeout >= 4_000 && normalCalls[0].timeout <= 4_600,
    `expected ~45% fullPage timeout, got ${normalCalls[0].timeout}`,
  );
  assert.equal(normalCalls[1].fullPage, false);
  assert.equal(normalCalls[1].animations, 'disabled');
  assert.equal(normalArtifact.status, 'degraded');
});

test('P36 4a: CDP Page.captureScreenshot fallback runs when viewport screenshot fails, detaches cleanly, and marks degraded', async () => {
  const recorder = new SessionRecorder(makeIds());
  const cdpCalls = [];
  let detached = 0;
  const browser = { isConnected: () => true };
  const cdpSession = {
    send: async (method, params) => {
      cdpCalls.push({ method, params });
      return { data: VALID_PNG_BYTES.toString('base64') };
    },
    detach: async () => {
      detached += 1;
    },
  };
  const screenshotCalls = [];
  const page = {
    isClosed: () => false,
    context: () => ({
      browser: () => browser,
      newCDPSession: async () => cdpSession,
    }),
    evaluate: async () => ({ width: 1280, height: 1200 }),
    screenshot: async (options) => {
      screenshotCalls.push({ ...options });
      throw new Error('document.fonts.ready timeout');
    },
  };

  const artifact = await recorder.captureScreenshot(page, {
    fullPage: true,
    timeout: 9_500,
    redaction: 'applied',
  });

  assert.equal(screenshotCalls.length, 2);
  assert.equal(screenshotCalls[0].fullPage, true);
  assert.equal(screenshotCalls[1].fullPage, false);
  assert.equal(screenshotCalls[1].animations, 'disabled');
  assert.deepEqual(cdpCalls, [
    {
      method: 'Page.captureScreenshot',
      params: { format: 'png', fromSurface: true },
    },
  ]);
  assert.equal(detached, 1, 'CDP session must always detach in finally');
  assert.equal(artifact.status, 'degraded');
  assert.equal(artifact.redaction, 'applied');
  assert.match(artifact.error ?? '', /FULL_PAGE_SCREENSHOT_DOWNGRADED/);
  assert.equal(artifact.bytes, VALID_PNG_BYTES.length);
});

test('P36 4a: CDP fallback skips gracefully when newCDPSession is absent, budget <= 200ms, or browser is dead', async () => {
  const recorder = new SessionRecorder(makeIds());

  // 1. Mock page without newCDPSession keeps original error.
  const noCdpPage = {
    isClosed: () => false,
    context: () => ({ browser: () => ({ isConnected: () => true }) }),
    screenshot: async () => {
      throw new Error('original-viewport-error');
    },
  };
  await assert.rejects(
    () =>
      recorder.captureScreenshot(noCdpPage, {
        fullPage: false,
        timeout: 5_000,
      }),
    /original-viewport-error/,
  );

  // 2. Remaining budget <= 200ms must not call newCDPSession.
  let cdpCreatedOnTightBudget = 0;
  const tightBudgetPage = {
    isClosed: () => false,
    context: () => ({
      browser: () => ({ isConnected: () => true }),
      newCDPSession: async () => {
        cdpCreatedOnTightBudget += 1;
        return {
          send: async () => ({ data: VALID_PNG_BYTES.toString('base64') }),
          detach: async () => {},
        };
      },
    }),
    screenshot: async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      throw new Error('tight-budget-timeout');
    },
  };
  await assert.rejects(
    () =>
      recorder.captureScreenshot(tightBudgetPage, {
        fullPage: false,
        timeout: 250,
      }),
    /tight-budget-timeout/,
  );
  assert.equal(cdpCreatedOnTightBudget, 0);

  // 3. Dead browser skips CDP fallback.
  let cdpCreatedOnDeadBrowser = 0;
  const deadPage = {
    isClosed: () => false,
    context: () => ({
      browser: () => ({ isConnected: () => false }),
      newCDPSession: async () => {
        cdpCreatedOnDeadBrowser += 1;
        return {
          send: async () => ({ data: VALID_PNG_BYTES.toString('base64') }),
          detach: async () => {},
        };
      },
    }),
    screenshot: async () => {
      throw new Error('browser-closed');
    },
  };
  await assert.rejects(
    () =>
      recorder.captureScreenshot(deadPage, {
        fullPage: false,
        timeout: 5_000,
      }),
    /browser-closed/,
  );
  assert.equal(cdpCreatedOnDeadBrowser, 0);
});

test('P36 4a+4b: CDP fallback still enforces F3 cross-origin drift discard and passes 9500ms inner timeout', async () => {
  let currentUrl = 'https://app.example.test/orders';
  const discarded = [];
  let detached = 0;
  let capturedTimeoutArg = null;

  const context = new EventEmitter();
  context.browser = () => ({ isConnected: () => true });
  context.pages = () => [page];
  context.exposeBinding = async () => {};
  context.close = async () => {};
  context.newCDPSession = async () => ({
    send: async () => {
      currentUrl = 'https://evil.example.test/steal';
      return { data: VALID_PNG_BYTES.toString('base64') };
    },
    detach: async () => {
      detached += 1;
    },
  });

  const page = new EventEmitter();
  page.url = () => currentUrl;
  page.isClosed = () => false;
  page.context = () => context;
  page.frames = () => [page];
  page.evaluate = async (callback) => {
    if (callback.toString().includes('scrollWidth')) {
      return { width: 1280, height: 1000 };
    }
    return [];
  };
  page.screenshot = async () => {
    throw new Error('fonts-hang');
  };

  const session = new BrowserSessionImpl(
    randomUUID(),
    { ...makeIds(), allowedOrigins: ['https://app.example.test'] },
    context,
    page,
    randomUUID(),
  );
  const originalCapture = session.recorder.captureScreenshot.bind(
    session.recorder,
  );
  session.recorder.captureScreenshot = async (targetPage, opts) => {
    capturedTimeoutArg = opts?.timeout ?? null;
    return originalCapture(targetPage, opts);
  };
  const originalDiscard = session.recorder.discardScreenshotArtifact.bind(
    session.recorder,
  );
  session.recorder.discardScreenshotArtifact = (artifact) => {
    discarded.push(artifact);
    originalDiscard(artifact);
  };

  try {
    await assert.rejects(
      () => session.captureScreenshot({ fullPage: true }),
      (error) => error.code === STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
    );
    assert.equal(capturedTimeoutArg, SCREENSHOT_CAPTURE_TIMEOUT_MS - 500);
    assert.equal(detached, 1);
    assert.equal(discarded.length, 1);
    assert.equal(discarded[0].status, 'degraded');
  } finally {
    await session.close();
  }
});

test('P36 4b: untracked third-party & detached child frames do not break capture, while live hung child frame fails closed with safe warn log', async () => {
  const token = 'p36-session-secret-token-99af';
  const origin = 'https://app.example.test';
  const storageValues = new Map([['access-token', token]]);
  const makeStorage = () => ({
    get length() {
      return storageValues.size;
    },
    key: (idx) => [...storageValues.keys()][idx] ?? null,
    getItem: (name) => storageValues.get(name) ?? null,
  });

  const runMockEvaluate = (callback, inputValue) => {
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    const prevFilter = globalThis.NodeFilter;
    globalThis.window = {
      sessionStorage: makeStorage(),
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.document = {
      body: { nodeType: 1, localName: 'body', style: {}, firstChild: null },
      documentElement: {
        nodeType: 1,
        localName: 'html',
        style: {},
        firstChild: null,
      },
      querySelectorAll: () => [],
    };
    globalThis.NodeFilter = { SHOW_TEXT: 4 };
    try {
      return callback(inputValue);
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevFilter === undefined) delete globalThis.NodeFilter;
      else globalThis.NodeFilter = prevFilter;
    }
  };

  let detachedThirdPartyGone = false;
  let includeUnloadingFrame = true;
  let thirdPartyStorageEvaluated = 0;

  const mainFrame = new EventEmitter();
  mainFrame.url = () => `${origin}/dashboard`;
  mainFrame.isClosed = () => false;
  mainFrame.isDetached = () => false;
  mainFrame.parentFrame = () => null;
  mainFrame.evaluate = async (callback, inputValue) => {
    if (callback.toString().includes('scrollWidth')) {
      return { width: 1280, height: 800 };
    }
    return runMockEvaluate(callback, inputValue);
  };
  mainFrame.screenshot = async () => VALID_PNG_BYTES;

  // Detached third-party child frame (unloading mid-read + already detached for masking).
  const detachedThirdParty = new EventEmitter();
  detachedThirdParty.url = () => 'https://analytics.thirdparty.test/pixel';
  detachedThirdParty.isDetached = () => detachedThirdPartyGone;
  detachedThirdParty.parentFrame = () => mainFrame;
  detachedThirdParty.evaluate = async () => {
    thirdPartyStorageEvaluated += 1;
    throw new Error('third-party frame should have been skipped');
  };
  detachedThirdParty.frameElement = async () => {
    throw new Error('detached child frame must not be hidden');
  };

  // Unloading same-origin child frame that disappears between before/after.
  const unloadingChild = new EventEmitter();
  unloadingChild.url = () => `${origin}/sub`;
  unloadingChild.isDetached = () => true;
  unloadingChild.parentFrame = () => mainFrame;
  unloadingChild.evaluate = async () => {
    throw new Error('detached frame must not be evaluated');
  };

  const context = new EventEmitter();
  context.browser = () => ({ isConnected: () => true });
  context.pages = () => [mainFrame];
  context.exposeBinding = async () => {};
  context.close = async () => {};
  mainFrame.context = () => context;
  mainFrame.mainFrame = () => mainFrame;

  let activeFrames = [mainFrame, detachedThirdParty, unloadingChild];
  mainFrame.frames = () => {
    if (includeUnloadingFrame) {
      includeUnloadingFrame = false;
      return activeFrames;
    }
    // Unloading child disappears from after-snapshot frames().
    return activeFrames.filter((frame) => frame !== unloadingChild);
  };

  const session = new BrowserSessionImpl(
    randomUUID(),
    {
      ...makeIds(),
      allowedOrigins: [origin],
      approvedAuthState: {
        origins: [
          {
            origin,
            localStorage: [],
            sessionStorage: [{ name: 'access-token', value: token }],
          },
        ],
      },
    },
    context,
    mainFrame,
    randomUUID(),
  );

  // Mark third-party child as detached before capture so mask enumeration skips it
  // while rememberCurrentSessionStorage also skips its untracked origin.
  detachedThirdPartyGone = true;

  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (line) => warnings.push(String(line));

  try {
    const okArtifact = await session.captureScreenshot({ fullPage: true });
    assert.equal(okArtifact.status, 'available');
    assert.equal(okArtifact.redaction, 'applied');
    assert.equal(
      thirdPartyStorageEvaluated,
      0,
      'untracked third-party child frame must be skipped in rememberCurrentSessionStorage',
    );

    // Now attach a LIVE hanging trusted child frame -> must fail closed in < 5000ms
    // and emit a safe structured enum warn log with zero URL/DOM/raw error text.
    const liveHungChild = new EventEmitter();
    liveHungChild.url = () => `${origin}/hung-secret-path?secret=${token}`;
    liveHungChild.isDetached = () => false;
    liveHungChild.parentFrame = () => mainFrame;
    liveHungChild.evaluate = async (callback, inputValue) => {
      if (callback.name === 'maskScreenshotFrame') {
        return new Promise(() => {});
      }
      return runMockEvaluate(callback, inputValue);
    };
    activeFrames = [mainFrame, liveHungChild];

    const startedAt = Date.now();
    await assert.rejects(
      () => session.captureScreenshot({ fullPage: true }),
      (error) => error.message === STABLE_REASON_CODES.CAPTURE_FAILED,
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(
      elapsedMs < 5_000,
      `live hung child frame must fail closed in < 5000ms, took ${elapsedMs}ms`,
    );

    const parsedWarnings = warnings.map((line) => JSON.parse(line));
    const captureWarn = parsedWarnings.find(
      (entry) => entry.event === 'browser.capture.failed',
    );
    assert.ok(
      captureWarn,
      'expected structured browser.capture.failed warn log',
    );
    assert.deepEqual(Object.keys(captureWarn).sort(), [
      'browserGone',
      'event',
      'frameCount',
      'fullPage',
      'stage',
    ]);
    assert.equal(captureWarn.stage, 'mask_frame');
    assert.equal(captureWarn.fullPage, true);
    assert.equal(captureWarn.frameCount, 2);
    assert.equal(captureWarn.browserGone, false);
    const rawWarnText = JSON.stringify(captureWarn);
    assert.equal(rawWarnText.includes(token), false);
    assert.equal(rawWarnText.includes('hung-secret-path'), false);
  } finally {
    console.warn = originalWarn;
    await session.close();
  }
});

test('P36 4b: BrowserSessionImpl.executeTool preserves pre_dispatch VERSION_CONFLICT marker through redaction', async () => {
  const page = new EventEmitter();
  page.isClosed = () => false;
  page.url = () => 'https://app.example.test/orders';
  const context = new EventEmitter();
  context.close = async () => {};
  const session = new BrowserSessionImpl(
    randomUUID(),
    { ...makeIds(), allowedOrigins: ['https://app.example.test'] },
    context,
    page,
    randomUUID(),
  );
  const snap = {
    snapshotId: randomUUID(),
    pageId: session.activePageId,
    stateVersion: 2,
    displayUrl: 'https://app.example.test/orders',
    title: 'Orders',
    nodes: [],
    consoleSummary: [],
    networkSummary: [],
  };
  session.executor.execute = async () => ({
    result: markPreDispatchVersionConflict({
      requestId: randomUUID(),
      actionId: null,
      status: 'failed',
      reasonCode: STABLE_REASON_CODES.VERSION_CONFLICT,
      data: snap,
      evidenceRefs: [],
    }),
    snapshot: snap,
  });
  try {
    const result = await session.executeTool({
      name: 'click',
      args: {
        target: {
          snapshotId: snap.snapshotId,
          pageId: snap.pageId,
          nodeId: 'main_node_0',
        },
      },
    });
    assert.equal(result.reasonCode, STABLE_REASON_CODES.VERSION_CONFLICT);
    assert.equal(isPreDispatchVersionConflict(result), true);
  } finally {
    await session.close();
  }
});
