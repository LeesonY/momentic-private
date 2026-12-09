// P25 #6 unit tests:
// - captureBrowserSnapshot rethrows on main-frame error when the browser is
//   disconnected or the page is closed instead of returning an
//   `inaccessible-main` fake snapshot.
// - Live pages with inaccessible cross-origin/detached child frames keep their
//   `inaccessible-frame-*` fallback behavior untouched.
// - BrowserSessionImpl.getSnapshot() validates browser connection & page
//   liveness before and after snapshot capture and throws AuthStateError with
//   code `BROWSER_UNAVAILABLE` when disconnected/closed, while still switching
//   tabs cleanly when a secondary tab remains alive.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
  BrowserSessionImpl,
  STABLE_REASON_CODES,
  captureBrowserSnapshot,
} from '../dist/index.js';

const ORIGIN = 'https://login.example.test';
const URL_HOME = `${ORIGIN}/dashboard`;

function makeHandle(value) {
  return {
    value,
    async evaluate(fn, arg) {
      return fn(value, arg?.value ?? arg);
    },
    async dispose() {},
  };
}

function makeMainFrame(options = {}) {
  const {
    url = URL_HOME,
    onEvaluateHandle,
    nodes = [
      {
        nodeId: 'testid_login-submit',
        frameId: 'main',
        role: 'button',
        name: '登录',
        text: '登录',
        visible: true,
        enabled: true,
        bounds: { left: 10, top: 10, width: 100, height: 32 },
        isSensitive: false,
      },
    ],
  } = options;
  return {
    url: () => url,
    name: () => '',
    parentFrame: () => null,
    async evaluateHandle(_fn, args) {
      if (onEvaluateHandle) return onEvaluateHandle(args);
      if (args) {
        return makeHandle({
          results: nodes,
          truncated: false,
          modalBlocksSubframes: false,
          byNodeId: new Map(),
          baseUri: url,
        });
      }
      return makeHandle({
        changed: () => false,
        targetUnchanged: () => true,
        enterButton: () => null,
        stop() {},
      });
    },
  };
}

function makeMockPage({
  url = URL_HOME,
  browser = { isConnected: () => true },
  closed = false,
  mainFrame = makeMainFrame({ url }),
  extraFrames = [],
  emptyFrames = false,
  onTitle,
} = {}) {
  const state = { closed, connected: browser.isConnected() };
  const browserObj = {
    isConnected: () => state.connected,
    _setConnected: (next) => {
      state.connected = next;
    },
  };
  const context = Object.assign(new EventEmitter(), {
    browser: () => browserObj,
    pages: () => [page],
    close: async () => {},
  });
  const page = Object.assign(new EventEmitter(), {
    context: () => context,
    url: () => url,
    title: async () => (onTitle ? onTitle() : 'Dashboard'),
    viewportSize: () => ({ width: 1280, height: 720 }),
    frames: () => (emptyFrames ? [] : [mainFrame, ...extraFrames]),
    mainFrame: () => mainFrame,
    isClosed: () => state.closed,
    _setClosed: (next) => {
      state.closed = next;
    },
    _browser: browserObj,
    _context: context,
  });
  return page;
}

function createSession(page, context = page._context) {
  return new BrowserSessionImpl(
    randomUUID(),
    {
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: [ORIGIN],
      mode: 'read_only',
    },
    context,
    page,
    randomUUID(),
  );
}

test('P25 #6: captureBrowserSnapshot rethrows main-frame errors when browser is disconnected instead of returning inaccessible-main', async () => {
  const mainFrame = makeMainFrame({
    onEvaluateHandle: async () => {
      throw new Error('Target page, context or browser has been closed');
    },
  });
  const page = makeMockPage({
    mainFrame,
    browser: { isConnected: () => false },
    closed: false,
  });

  await assert.rejects(
    () => captureBrowserSnapshot(page, { pageId: randomUUID() }),
    /Target page, context or browser has been closed/,
  );
});

test('P25 #6: captureBrowserSnapshot rethrows main-frame errors when page is closed and rejects empty frames on dead page', async () => {
  const closedErrorFrame = makeMainFrame({
    onEvaluateHandle: async () => {
      throw new Error('Execution context was destroyed');
    },
  });
  const closedPage = makeMockPage({
    mainFrame: closedErrorFrame,
    closed: true,
  });

  await assert.rejects(
    () => captureBrowserSnapshot(closedPage, { pageId: randomUUID() }),
    /Execution context was destroyed/,
  );

  const emptyDeadPage = makeMockPage({
    emptyFrames: true,
    browser: { isConnected: () => false },
  });
  await assert.rejects(
    () => captureBrowserSnapshot(emptyDeadPage, { pageId: randomUUID() }),
    /BROWSER_UNAVAILABLE/,
  );
});

test('P25 #6: live page with inaccessible cross-origin or detached child frame still records inaccessible-frame-* without breaking', async () => {
  const crossOriginChild = {
    url: () => 'https://third-party.other.test/widget',
    name: () => 'widget',
    parentFrame: () => mainFrame,
    async evaluateHandle() {
      throw new Error('should not evaluate cross-origin child');
    },
  };
  const detachedChild = {
    url: () => `${ORIGIN}/sub`,
    name: () => 'detached',
    parentFrame: () => mainFrame,
    async evaluateHandle() {
      throw new Error('Frame was detached');
    },
  };
  const mainFrame = makeMainFrame();
  const page = makeMockPage({
    mainFrame,
    extraFrames: [crossOriginChild, detachedChild],
    closed: false,
    browser: { isConnected: () => true },
  });

  const snap = await captureBrowserSnapshot(page, { pageId: randomUUID() });
  assert.equal(
    snap.nodes.some((n) => n.nodeId === 'testid_login-submit'),
    true,
    'main frame node preserved',
  );
  assert.equal(
    snap.nodes.some((n) => n.nodeId === 'inaccessible-main'),
    false,
    'live main frame must never be marked inaccessible-main',
  );
  assert.equal(
    snap.nodes.some((n) => n.nodeId === 'inaccessible-frame-1-widget'),
    true,
    'cross-origin child frame fallback preserved',
  );
  assert.equal(
    snap.nodes.some((n) => n.nodeId === 'inaccessible-frame-2-detached'),
    true,
    'detached child frame fallback preserved on live page',
  );
});

test('P25 #6: live page transient main-frame fallback still reports inaccessible-main and calls onIncomplete when page and browser remain alive', async () => {
  const mainFrame = makeMainFrame({
    onEvaluateHandle: async () => {
      throw new Error('Transient navigation race');
    },
  });
  const page = makeMockPage({
    mainFrame,
    closed: false,
    browser: { isConnected: () => true },
  });

  let incomplete = false;
  const snap = await captureBrowserSnapshot(page, {
    pageId: randomUUID(),
    onIncomplete: () => {
      incomplete = true;
    },
  });
  assert.equal(incomplete, true);
  assert.equal(
    snap.nodes.some((n) => n.nodeId === 'inaccessible-main'),
    true,
  );
});

test('P25 #6: BrowserSessionImpl.getSnapshot throws BROWSER_UNAVAILABLE before, during, and right after capture on dead browser or closed page', async () => {
  // 1. Disconnected before getSnapshot() (even before page.isClosed flips)
  const deadBeforePage = makeMockPage({
    browser: { isConnected: () => false },
    closed: false,
  });
  const deadBeforeSession = createSession(deadBeforePage);
  await assert.rejects(
    () => deadBeforeSession.getSnapshot({ forceFresh: true }),
    (err) => err?.code === STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );
  await assert.rejects(
    () => deadBeforeSession.getSnapshot(),
    (err) => err?.code === STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );

  // 2. Sole page closed before getSnapshot()
  const closedBeforePage = makeMockPage({ closed: true });
  const closedBeforeSession = createSession(closedBeforePage);
  await assert.rejects(
    () => closedBeforeSession.getSnapshot({ forceFresh: true }),
    (err) => err?.code === STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );

  // 3. Browser disconnects mid-capture during evaluateHandle
  let midPage;
  const midCrashFrame = makeMainFrame({
    onEvaluateHandle: async () => {
      midPage._browser._setConnected(false);
      throw new Error('Target page, context or browser has been closed');
    },
  });
  midPage = makeMockPage({ mainFrame: midCrashFrame });
  const midSession = createSession(midPage);
  await assert.rejects(
    () => midSession.getSnapshot({ forceFresh: true }),
    (err) => err?.code === STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );

  // 4. Browser disconnects right after captureBrowserSnapshot completes (post-capture check)
  let postPage;
  const postCrashFrame = makeMainFrame({
    onEvaluateHandle: async (args) => {
      if (args) {
        // Flip browser disconnected just as main extraction finishes.
        postPage._browser._setConnected(false);
        return makeHandle({
          results: [
            {
              nodeId: 'testid_login-submit',
              frameId: 'main',
              role: 'button',
              name: '登录',
              text: '登录',
              visible: true,
              enabled: true,
              bounds: { left: 10, top: 10, width: 100, height: 32 },
              isSensitive: false,
            },
          ],
          truncated: false,
          modalBlocksSubframes: false,
          byNodeId: new Map(),
          baseUri: URL_HOME,
        });
      }
      return makeHandle({
        changed: () => false,
        targetUnchanged: () => true,
        enterButton: () => null,
        stop() {},
      });
    },
  });
  postPage = makeMockPage({ mainFrame: postCrashFrame });
  const postSession = createSession(postPage);
  await assert.rejects(
    () => postSession.getSnapshot({ forceFresh: true }),
    (err) => err?.code === STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );

  // 5. Cached snapshot must NOT be returned after browser disconnects
  const cachedPage = makeMockPage();
  const cachedSession = createSession(cachedPage);
  const first = await cachedSession.getSnapshot({ forceFresh: true });
  assert.equal(first.nodes[0]?.nodeId, 'testid_login-submit');
  cachedPage._browser._setConnected(false);
  await assert.rejects(
    () => cachedSession.getSnapshot(),
    (err) => err?.code === STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );
});

test('P25 #6: BrowserSessionImpl.getSnapshot reconciles to a remaining live tab when the active tab closed on a connected browser', async () => {
  const browser = { isConnected: () => true };
  let page1Closed = false;
  let page2Closed = false;
  const pages = [];
  const context = Object.assign(new EventEmitter(), {
    browser: () => browser,
    pages: () => pages.filter((p) => !p.isClosed()),
    close: async () => {},
  });
  const makeTab = (url, label, isClosedFn) => {
    const frame = makeMainFrame({
      url,
      nodes: [
        {
          nodeId: `testid_${label}`,
          frameId: 'main',
          role: 'button',
          name: label,
          text: label,
          visible: true,
          enabled: true,
          bounds: { left: 10, top: 10, width: 100, height: 32 },
          isSensitive: false,
        },
      ],
    });
    return Object.assign(new EventEmitter(), {
      context: () => context,
      url: () => url,
      title: async () => label,
      viewportSize: () => ({ width: 1280, height: 720 }),
      frames: () => [frame],
      mainFrame: () => frame,
      isClosed: isClosedFn,
      opener: async () => null,
    });
  };

  const tab1 = makeTab(`${ORIGIN}/tab1`, 'tab1-btn', () => page1Closed);
  const tab2 = makeTab(`${ORIGIN}/tab2`, 'tab2-btn', () => page2Closed);
  pages.push(tab1, tab2);

  const session = createSession(tab1, context);
  context.emit('page', tab2);
  page1Closed = true;
  tab1.emit('close');

  const recovered = await session.getSnapshot({ forceFresh: true });
  assert.equal(
    recovered.nodes.some((n) => n.nodeId === 'testid_tab2-btn'),
    true,
    'getSnapshot switches to the remaining live tab instead of throwing BROWSER_UNAVAILABLE',
  );
});
