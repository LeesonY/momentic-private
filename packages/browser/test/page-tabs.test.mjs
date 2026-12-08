import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  PageTabManager,
  PolicyInterceptor,
  STABLE_REASON_CODES,
  SessionRecorder,
  ToolExecutor,
  WaitAndRecoveryManager,
  clearTrackedMainDocumentStatus,
  getTrackedMainDocumentGeneration,
  getTrackedMainDocumentStatus,
  trackContextMainDocumentResponses,
  trackPageMainDocumentResponses,
} from '../dist/index.js';

function createMockContext() {
  const emitter = new EventEmitter();
  return {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
  };
}

function createMockPage({
  url = 'http://app.example.test/start',
  title = 'Start',
  opener = null,
  onTitle,
  onWaitForLoadState,
  onBringToFront,
} = {}) {
  const emitter = new EventEmitter();
  let currentUrl = url;
  let closed = false;
  let titleCalls = 0;
  let loadStateCalls = 0;
  let bringToFrontCalls = 0;

  const mainFrame = {
    url: () => currentUrl,
    page: () => page,
  };

  const page = {
    url: () => currentUrl,
    isClosed: () => closed,
    mainFrame: () => mainFrame,
    frames: () => [mainFrame],
    viewportSize: () => ({ width: 1280, height: 720 }),
    opener: async () => opener,
    title: async () => {
      titleCalls++;
      if (onTitle) return onTitle(page);
      return title;
    },
    waitForLoadState: async (state, opts) => {
      loadStateCalls++;
      if (onWaitForLoadState) return onWaitForLoadState(page, state, opts);
    },
    bringToFront: async () => {
      bringToFrontCalls++;
      if (onBringToFront) return onBringToFront(page);
    },
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
    _setUrl(nextUrl) {
      currentUrl = nextUrl;
    },
    _navigate(nextUrl) {
      currentUrl = nextUrl;
      emitter.emit('framenavigated', mainFrame);
    },
    _close({ emitEvent = true } = {}) {
      closed = true;
      if (emitEvent) emitter.emit('close');
    },
    get _stats() {
      return { titleCalls, loadStateCalls, bringToFrontCalls };
    },
  };

  return page;
}

test('single live page omits openPages; >=2 live pages report creation order, openedByAction, and cross-origin redaction', async () => {
  const context = createMockContext();
  const tab1 = createMockPage({
    url: 'http://app.example.test/home?token=secret-tok',
    title: 'Home secret-val',
  });
  const tab1Id = randomUUID();
  const policy = new PolicyInterceptor({
    mode: 'non_submitting',
    allowedOrigins: ['http://app.example.test'],
  });
  const tabs = new PageTabManager({
    context,
    initialPage: tab1,
    initialPageId: tab1Id,
    policy,
    redactText: (s) => s.replaceAll('secret-val', '•'),
  });

  // 1. Single page omits openPages.
  assert.equal(await tabs.collectOpenPages(), undefined);

  // 2. Open same-origin popup + cross-origin popup + userinfo-blocked popup + non-HTTP popup.
  tabs.beginAction();
  const samePopup = createMockPage({
    url: 'http://app.example.test/popup?access_token=abc#frag',
    title: 'Popup secret-val Bearer tok123',
    opener: tab1,
  });
  const crossPopup = createMockPage({
    url: 'https://user:pass@evil.example.test/private/path?token=xyz#hash',
    title: 'MUST NEVER BE READ',
    opener: tab1,
  });
  const userinfoPopup = createMockPage({
    url: 'http://user:pass@app.example.test/private',
    title: 'NEVER READ USERINFO',
    opener: tab1,
  });
  const dataPopup = createMockPage({
    url: 'data:text/html,<h1>secret</h1>',
    title: 'NEVER',
    opener: tab1,
  });
  const blankPopup = createMockPage({
    url: 'about:blank',
    title: 'NEVER',
    opener: tab1,
  });

  context.emit('page', samePopup);
  context.emit('page', crossPopup);
  context.emit('page', userinfoPopup);
  context.emit('page', dataPopup);
  context.emit('page', blankPopup);

  const openPages = await tabs.collectOpenPages({
    skipWait: true,
    activeTitle: 'Home secret-val',
  });
  assert.ok(openPages);
  assert.equal(openPages.length, 6);

  // Tab 1 (initial)
  assert.equal(openPages[0].pageId, tab1Id);
  assert.equal(openPages[0].active, true);
  assert.equal(openPages[0].openedByAction, false);
  assert.equal(openPages[0].sameOrigin, true);
  assert.equal(openPages[0].switchable, true);
  assert.equal(openPages[0].title, 'Home •');
  assert.equal(openPages[0].displayUrl.includes('secret-tok'), false);
  assert.equal(
    tab1._stats.titleCalls,
    0,
    'activeTitle reuses already-captured title without redundant RPC',
  );

  // Same-origin popup: userinfo stripped, sensitive query & auth text redacted.
  assert.equal(openPages[1].pageId, tabs.getPageId(samePopup));
  assert.equal(openPages[1].active, false);
  assert.equal(openPages[1].openedByAction, true);
  assert.equal(openPages[1].sameOrigin, true);
  assert.equal(openPages[1].switchable, true);
  assert.equal(openPages[1].displayUrl.includes('user:pass'), false);
  assert.equal(openPages[1].displayUrl.includes('abc'), false);
  assert.equal(openPages[1].title, 'Popup • Bearer [redacted]');

  // Cross-origin popup: origin only, empty title, NEVER called title()/waitForLoadState().
  assert.equal(openPages[2].pageId, tabs.getPageId(crossPopup));
  assert.equal(openPages[2].displayUrl, 'https://evil.example.test');
  assert.equal(openPages[2].title, '');
  assert.equal(openPages[2].openedByAction, true);
  assert.equal(openPages[2].sameOrigin, false);
  assert.equal(openPages[2].switchable, false);
  assert.equal(crossPopup._stats.titleCalls, 0);
  assert.equal(crossPopup._stats.loadStateCalls, 0);

  // Same-origin userinfo popup: blocked by policy, strips userinfo & path, never reads title.
  assert.equal(openPages[3].displayUrl, 'http://app.example.test');
  assert.equal(openPages[3].title, '');
  assert.equal(openPages[3].switchable, false);
  assert.equal(userinfoPopup._stats.titleCalls, 0);

  // Non-HTTP popup: scheme only, empty title.
  assert.equal(openPages[4].displayUrl, 'data:');
  assert.equal(openPages[4].title, '');
  assert.equal(openPages[4].switchable, false);
  assert.equal(dataPopup._stats.titleCalls, 0);

  // Blank popup: about:blank, empty title, not switchable.
  assert.equal(openPages[5].displayUrl, 'about:blank');
  assert.equal(openPages[5].title, '');
  assert.equal(openPages[5].switchable, false);
  assert.equal(blankPopup._stats.titleCalls, 0);

  // includeOpenedByAction: false clears openedByAction on snapshot reads.
  const withoutFlag = await tabs.collectOpenPages({
    includeOpenedByAction: false,
    skipWait: true,
  });
  assert.ok(withoutFlag?.every((p) => p.openedByAction === false));

  // Subsequent beginAction() clears openedByAction.
  tabs.beginAction();
  const afterNextAction = await tabs.collectOpenPages({ skipWait: true });
  assert.ok(afterNextAction?.every((p) => p.openedByAction === false));
});

test('opener chain reparenting, history fallback, non-active close isolation, and synchronous reconcileActivePage', async () => {
  const context = createMockContext();
  const tab1 = createMockPage({
    url: 'http://app.example.test/1',
    title: 'T1',
  });
  const tab1Id = randomUUID();
  const policy = new PolicyInterceptor({
    mode: 'non_submitting',
    allowedOrigins: ['http://app.example.test'],
  });
  const closedEvents = [];
  const tabs = new PageTabManager({
    context,
    initialPage: tab1,
    initialPageId: tab1Id,
    policy,
    onPageClosed: (closedId, activeChanged) => {
      closedEvents.push({ closedId, activeChanged });
    },
  });

  // Tab 1 opens Tab 2 with opener() === null (like <a target="_blank"> noopener).
  const tab2 = createMockPage({
    url: 'http://app.example.test/2',
    title: 'T2',
    opener: null,
  });
  context.emit('page', tab2);
  const tab2Id = tabs.getPageId(tab2);
  assert.ok(tab2Id);

  // Switch to Tab 2, then Tab 2 opens Tab 3 and a cross-origin Tab 4.
  const sw2 = await tabs.switchPage(tab2Id);
  assert.equal(sw2.status, 'succeeded');
  assert.equal(tabs.activePageId, tab2Id);

  const tab3 = createMockPage({
    url: 'http://app.example.test/3',
    title: 'T3',
    opener: tab2,
  });
  const tab4Cross = createMockPage({
    url: 'https://other.example.test/secret',
    title: 'Secret',
    opener: tab2,
  });
  context.emit('page', tab3);
  context.emit('page', tab4Cross);
  const tab3Id = tabs.getPageId(tab3);
  const tab4Id = tabs.getPageId(tab4Cross);
  assert.ok(tab3Id && tab4Id);

  // Switch to Tab 3.
  const sw3 = await tabs.switchPage(tab3Id);
  assert.equal(sw3.status, 'succeeded');
  assert.equal(tabs.activePageId, tab3Id);

  // Closing non-active Tab 2 must NOT change activePageId (stays Tab 3)
  // and must reparent Tab 3's opener to Tab 1.
  tab2._close();
  assert.equal(tabs.activePageId, tab3Id);
  assert.equal(tabs.getPageById(tab2Id), undefined);
  assert.deepEqual(closedEvents.at(-1), {
    closedId: tab2Id,
    activeChanged: false,
  });

  // Closing active Tab 3 without emitting 'close' yet: reconcileActivePage
  // synchronously falls back through reparented opener chain to Tab 1 (NOT tab4Cross).
  tab3._close({ emitEvent: false });
  const reconciled = tabs.reconcileActivePage();
  assert.equal(reconciled?.pageId, tab1Id);
  assert.equal(tabs.activePageId, tab1Id);
  assert.equal(tabs.activePage, tab1);
  // Subsequent close event is idempotent.
  tab3.emit('close');
  assert.equal(tabs.activePageId, tab1Id);

  // Closing remaining cross-origin tab leaves only Tab 1 -> openPages omitted again.
  tab4Cross._close();
  assert.equal(await tabs.collectOpenPages({ skipWait: true }), undefined);
});

test('switchPage enforces policy before load, after domcontentloaded, and after bringToFront (TOCTOU)', async () => {
  const context = createMockContext();
  const tab1 = createMockPage({
    url: 'http://app.example.test/1',
    title: 'T1',
  });
  const tab1Id = randomUUID();
  const policy = new PolicyInterceptor({
    mode: 'non_submitting',
    allowedOrigins: ['http://app.example.test'],
  });
  const tabs = new PageTabManager({
    context,
    initialPage: tab1,
    initialPageId: tab1Id,
    policy,
  });

  // 1. Unknown pageId -> TARGET_NOT_FOUND
  const missing = await tabs.switchPage(randomUUID());
  assert.deepEqual(missing, {
    status: 'failed',
    reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
  });

  // 2. Cross-origin page -> TARGET_NOT_ALLOWED without calling loadState or bringToFront
  const cross = createMockPage({
    url: 'https://evil.example.test/x',
    title: 'Evil',
  });
  context.emit('page', cross);
  const crossId = tabs.getPageId(cross);
  const crossRes = await tabs.switchPage(crossId);
  assert.deepEqual(crossRes, {
    status: 'denied',
    reasonCode: STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
  });
  assert.equal(tabs.activePageId, tab1Id);
  assert.equal(cross._stats.loadStateCalls, 0);
  assert.equal(cross._stats.bringToFrontCalls, 0);

  // 3. Delayed cross-origin redirect during domcontentloaded (TOCTOU Check 2)
  const redirectOnLoad = createMockPage({
    url: 'http://app.example.test/bounce',
    onWaitForLoadState: async (page) => {
      page._setUrl('https://evil.example.test/landed');
    },
  });
  context.emit('page', redirectOnLoad);
  const redirectId = tabs.getPageId(redirectOnLoad);
  const redirectRes = await tabs.switchPage(redirectId);
  assert.deepEqual(redirectRes, {
    status: 'denied',
    reasonCode: STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
  });
  assert.equal(tabs.activePageId, tab1Id);
  assert.equal(redirectOnLoad._stats.bringToFrontCalls, 0);

  // 4. Redirect during bringToFront (TOCTOU Check 3) restores previous active page
  const redirectOnFocus = createMockPage({
    url: 'http://app.example.test/focus-bounce',
    onBringToFront: async (page) => {
      page._setUrl('https://evil.example.test/after-focus');
    },
  });
  context.emit('page', redirectOnFocus);
  const focusId = tabs.getPageId(redirectOnFocus);
  const focusRes = await tabs.switchPage(focusId);
  assert.deepEqual(focusRes, {
    status: 'denied',
    reasonCode: STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
  });
  assert.equal(tabs.activePageId, tab1Id);

  // 5. Delayed navigation from about:blank -> allowed URL succeeds
  const slowPopup = createMockPage({ url: 'about:blank', title: 'Slow' });
  context.emit('page', slowPopup);
  const slowId = tabs.getPageId(slowPopup);
  setTimeout(() => slowPopup._navigate('http://app.example.test/ready'), 30);
  const slowRes = await tabs.switchPage(slowId);
  assert.equal(slowRes.status, 'succeeded');
  assert.equal(tabs.activePageId, slowId);
  assert.equal(slowPopup._stats.bringToFrontCalls, 1);
});

test('defensive compatibility with minimal pure-Node mock pages and contexts', async () => {
  const minimalContext = {};
  const minimalPage = {
    url: () => 'http://app.example.test/minimal',
  };
  const pageId = randomUUID();
  const policy = new PolicyInterceptor({
    mode: 'non_submitting',
    allowedOrigins: ['http://app.example.test'],
  });
  const tabs = new PageTabManager({
    context: minimalContext,
    initialPage: minimalPage,
    initialPageId: pageId,
    policy,
  });

  assert.equal(tabs.activePageId, pageId);
  assert.equal(tabs.getPageById(pageId), minimalPage);
  assert.equal(await tabs.collectOpenPages(), undefined);
  const sw = await tabs.switchPage(pageId);
  assert.equal(sw.status, 'succeeded');
  assert.equal(tabs.activePageId, pageId);
});

test('context-level main-document response tracking captures popup initial status before page listener attaches and deduplicates', () => {
  const context = createMockContext();
  const tab1 = createMockPage({ url: 'http://app.example.test/main' });
  const popup = createMockPage({ url: 'about:blank' });

  trackContextMainDocumentResponses(context);
  trackPageMainDocumentResponses(tab1);

  // Tab 1 gets 200.
  const req1 = {
    isNavigationRequest: () => true,
    frame: () => tab1.mainFrame(),
    url: () => 'http://app.example.test/main',
  };
  const res1 = {
    request: () => req1,
    frame: () => tab1.mainFrame(),
    url: () => 'http://app.example.test/main',
    status: () => 200,
  };
  context.emit('request', req1);
  tab1.emit('request', req1); // duplicate ignored
  context.emit('response', res1);
  tab1.emit('response', res1); // duplicate ignored
  const genBeforeCommit = getTrackedMainDocumentGeneration(tab1);
  tab1._navigate('http://app.example.test/main');
  assert.equal(getTrackedMainDocumentStatus(tab1), 200);
  assert.equal(getTrackedMainDocumentGeneration(tab1), genBeforeCommit + 1);

  // Popup receives 201 and navigates BEFORE trackPageMainDocumentResponses(popup) attaches!
  const req2 = {
    isNavigationRequest: () => true,
    frame: () => popup.mainFrame(),
    url: () => 'http://app.example.test/popup-201',
  };
  const res2 = {
    request: () => req2,
    frame: () => popup.mainFrame(),
    url: () => 'http://app.example.test/popup-201',
    status: () => 201,
  };
  context.emit('request', req2);
  context.emit('response', res2);
  // Popup already committed its URL before context.on('page') attached page listeners.
  popup._setUrl('http://app.example.test/popup-201');
  trackPageMainDocumentResponses(popup);

  assert.equal(getTrackedMainDocumentStatus(popup), 201);
  assert.equal(getTrackedMainDocumentStatus(tab1), 200);

  // Same-origin SPA pushState on popup retains 201 while tab1 retains 200.
  popup._navigate('http://app.example.test/popup-201/sub');
  assert.equal(getTrackedMainDocumentStatus(popup), 201);
  assert.equal(getTrackedMainDocumentStatus(tab1), 200);

  // Another popup that stays at about:blank never promotes any status.
  const blankPopup = createMockPage({ url: 'about:blank' });
  trackPageMainDocumentResponses(blankPopup);
  assert.equal(getTrackedMainDocumentStatus(blankPopup), null);
});

test('deferred context response queue resolves popup initial 302->201/404 after res.frame() becomes available and blocks invalidated/204 promotion', () => {
  const context = createMockContext();
  const withContext = (page) => Object.assign(page, { context: () => context });
  const tab1 = withContext(
    createMockPage({ url: 'http://app.example.test/main' }),
  );
  const popup201 = withContext(
    createMockPage({ url: 'http://app.example.test/popup-201' }),
  );
  const popup404 = withContext(
    createMockPage({ url: 'http://app.example.test/popup-404' }),
  );

  trackContextMainDocumentResponses(context);
  trackPageMainDocumentResponses(tab1);

  // Tab 1 commits 200.
  const reqTab1 = {
    isNavigationRequest: () => true,
    frame: () => tab1.mainFrame(),
    url: () => 'http://app.example.test/main',
  };
  const resTab1 = {
    request: () => reqTab1,
    frame: () => tab1.mainFrame(),
    url: () => 'http://app.example.test/main',
    status: () => 200,
  };
  context.emit('response', resTab1);
  tab1._navigate('http://app.example.test/main');
  assert.equal(getTrackedMainDocumentStatus(tab1), 200);

  // Simulate Playwright 1.63.0 timing: res.frame() throws during initial
  // context.on('response') for two popups (one with 302->201, one with 404).
  let popup201FrameReady = false;
  let popup404FrameReady = false;
  const frameNotReady = () => {
    throw new Error(
      'Frame for this navigation request is not available, because the request was issued before the frame is created.',
    );
  };

  const reqRedir = {
    isNavigationRequest: () => true,
    url: () => 'http://app.example.test/go-201',
  };
  const resRedir = {
    request: () => reqRedir,
    frame: () => (popup201FrameReady ? popup201.mainFrame() : frameNotReady()),
    url: () => 'http://app.example.test/go-201',
    status: () => 302,
  };
  const req201 = {
    isNavigationRequest: () => true,
    url: () => 'http://app.example.test/popup-201',
  };
  const res201 = {
    request: () => req201,
    frame: () => (popup201FrameReady ? popup201.mainFrame() : frameNotReady()),
    url: () => 'http://app.example.test/popup-201',
    status: () => 201,
  };
  const req404 = {
    isNavigationRequest: () => true,
    url: () => 'http://app.example.test/popup-404',
  };
  const res404 = {
    request: () => req404,
    frame: () => (popup404FrameReady ? popup404.mainFrame() : frameNotReady()),
    url: () => 'http://app.example.test/popup-404',
    status: () => 404,
  };

  context.emit('response', resRedir);
  context.emit('response', res201);
  context.emit('response', res404);

  // First popup201 attaches while popup404's frame still throws: popup201 binds
  // strictly to 201 (302 overwritten by 201), popup404 stays deferred, tab1 keeps 200.
  popup201FrameReady = true;
  trackPageMainDocumentResponses(popup201);
  assert.equal(getTrackedMainDocumentStatus(popup201), 201);
  assert.equal(getTrackedMainDocumentStatus(tab1), 200);

  // Next popup404's frame becomes ready: binds strictly to 404 without cross-tab leak.
  popup404FrameReady = true;
  assert.equal(getTrackedMainDocumentStatus(popup404), 404);
  assert.equal(getTrackedMainDocumentStatus(popup201), 201);
  assert.equal(getTrackedMainDocumentStatus(tab1), 200);

  // Hardening: 204/205 responses and explicitly invalidated pages never promote.
  const page204 = withContext(
    createMockPage({ url: 'http://app.example.test/no-content' }),
  );
  const req204 = {
    isNavigationRequest: () => true,
    url: () => 'http://app.example.test/no-content',
  };
  const res204 = {
    request: () => req204,
    frame: () => page204.mainFrame(),
    url: () => 'http://app.example.test/no-content',
    status: () => 204,
  };
  context.emit('response', res204);
  trackPageMainDocumentResponses(page204);
  assert.equal(getTrackedMainDocumentStatus(page204), null);

  const invalidatedPage = withContext(
    createMockPage({ url: 'http://app.example.test/after-fail' }),
  );
  trackPageMainDocumentResponses(invalidatedPage);
  clearTrackedMainDocumentStatus(invalidatedPage);
  const reqLate = {
    isNavigationRequest: () => true,
    url: () => 'http://app.example.test/after-fail',
  };
  const resLate = {
    request: () => reqLate,
    frame: () => invalidatedPage.mainFrame(),
    url: () => 'http://app.example.test/after-fail',
    status: () => 200,
  };
  context.emit('response', resLate);
  assert.equal(getTrackedMainDocumentStatus(invalidatedPage), null);
});

test('ToolExecutor rejects cross-origin non-active page bypass across observe/scroll/wait_for/capture/inspect_network', async () => {
  const executor = new ToolExecutor();
  const tab1Id = randomUUID();
  const crossId = randomUUID();
  const tab1 = createMockPage({ url: 'http://app.example.test/main' });
  const cross = createMockPage({ url: 'https://evil.example.test/secret' });
  const policy = new PolicyInterceptor({
    mode: 'non_submitting',
    allowedOrigins: ['http://app.example.test'],
  });
  const recorder = new SessionRecorder({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
  });
  const waiter = new WaitAndRecoveryManager();
  const baselineSnapshot = {
    snapshotId: randomUUID(),
    pageId: tab1Id,
    frameIds: ['main'],
    displayUrl: 'http://app.example.test/main',
    title: 'Main',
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
  };
  const pages = new Map([
    [tab1Id, tab1],
    [crossId, cross],
  ]);

  const ctx = () => ({
    page: tab1,
    pageId: tab1Id,
    getPage: (id) => pages.get(id),
    stateVersion: 1,
    currentSnapshot: baselineSnapshot,
    policy,
    recorder,
    waiter,
  });

  const bypassCalls = [
    { name: 'observe', args: { pageId: crossId } },
    {
      name: 'scroll',
      args: { pageId: crossId, direction: 'down', pixels: 100 },
    },
    {
      name: 'wait_for',
      args: { pageId: crossId, condition: 'dom_ready', timeoutMs: 500 },
    },
    { name: 'capture', args: { pageId: crossId, reason: 'spy' } },
    { name: 'inspect_network', args: { pageId: crossId, limit: 10 } },
  ];

  for (const call of bypassCalls) {
    const { result } = await executor.execute(call, ctx());
    assert.equal(result.status, 'denied', `${call.name} should be denied`);
    assert.equal(
      result.reasonCode,
      STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
      `${call.name} should return TARGET_NOT_ALLOWED`,
    );
  }
});

test('ToolExecutor switch_page handles missing, denied, post-capture TOCTOU rollback, and click-closes-tab fallback', async () => {
  const executor = new ToolExecutor();
  const tab1Id = randomUUID();
  const tab2Id = randomUUID();
  const tab1 = createMockPage({
    url: 'http://app.example.test/main',
    title: 'Main',
  });
  const tab2 = createMockPage({
    url: 'http://app.example.test/bounce',
    title: 'Bounce',
    onTitle: async (page) => {
      // Simulate cross-origin navigation committing during snapshot capture!
      page._setUrl('https://evil.example.test/hijacked');
      return 'Hijacked';
    },
  });
  // Minimal evaluateHandle mock so captureBrowserSnapshot completes cleanly on mocks.
  const stubFrameEval = (page) => {
    const mf = page.mainFrame();
    mf.name = () => '';
    mf.parentFrame = () => null;
    mf.evaluateHandle = async (fn) => {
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
    };
  };
  stubFrameEval(tab1);
  stubFrameEval(tab2);

  const policy = new PolicyInterceptor({
    mode: 'non_submitting',
    allowedOrigins: ['http://app.example.test'],
  });
  const recorder = new SessionRecorder({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
  });
  const waiter = new WaitAndRecoveryManager();
  const baselineSnapshot = {
    snapshotId: randomUUID(),
    pageId: tab1Id,
    frameIds: ['main'],
    displayUrl: 'http://app.example.test/main',
    title: 'Main',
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
  };

  let restoredTo = null;
  const { result: rollbackRes } = await executor.execute(
    { name: 'switch_page', args: { pageId: tab2Id } },
    {
      page: tab1,
      pageId: tab1Id,
      getPage: (id) =>
        id === tab1Id ? tab1 : id === tab2Id ? tab2 : undefined,
      stateVersion: 1,
      currentSnapshot: baselineSnapshot,
      policy,
      recorder,
      waiter,
      switchPage: async () => ({
        status: 'succeeded',
        pageId: tab2Id,
        page: tab2,
        previousPageId: tab1Id,
      }),
      restoreActivePage: (id) => {
        restoredTo = id;
        return true;
      },
    },
  );
  assert.equal(rollbackRes.status, 'denied');
  assert.equal(rollbackRes.reasonCode, STABLE_REASON_CODES.TARGET_NOT_ALLOWED);
  assert.equal(restoredTo, tab1Id);
  assert.equal(rollbackRes.data.pageId, tab1Id);
});

test('closing the active tab never falls back onto a cross-origin opener while an allowed page is live', async () => {
  const context = createMockContext();
  const main = createMockPage({ url: 'http://app.example.test/main' });
  const mainId = randomUUID();
  const policy = new PolicyInterceptor({
    mode: 'non_submitting',
    allowedOrigins: ['http://app.example.test'],
  });
  const tabs = new PageTabManager({
    context,
    initialPage: main,
    initialPageId: mainId,
    policy,
  });
  // main -> cross-origin B (opener main) -> same-origin C (opener B).
  const crossB = createMockPage({
    url: 'https://evil.example.test/opener',
    opener: main,
  });
  context.emit('page', crossB);
  const childC = createMockPage({
    url: 'http://app.example.test/child',
    opener: crossB,
  });
  context.emit('page', childC);
  await new Promise((resolve) => setImmediate(resolve));
  const crossId = tabs.getPageId(crossB);
  const childId = tabs.getPageId(childC);
  assert.ok(crossId && childId);

  assert.equal((await tabs.switchPage(childId)).status, 'succeeded');
  assert.equal(tabs.activePageId, childId);
  childC._close();
  assert.notEqual(tabs.activePageId, crossId);
  assert.equal(tabs.activePageId, mainId);

  // With no allowed page left, a live page is still chosen (never null).
  const tabs2 = new PageTabManager({
    context: createMockContext(),
    initialPage: createMockPage({ url: 'https://evil.example.test/only' }),
    initialPageId: randomUUID(),
    policy,
  });
  assert.ok(tabs2.reconcileActivePage());
});

test('a background tab whose title read never settles does not hold collectOpenPages', async () => {
  const context = createMockContext();
  const main = createMockPage({ url: 'http://app.example.test/main' });
  const policy = new PolicyInterceptor({
    mode: 'non_submitting',
    allowedOrigins: ['http://app.example.test'],
  });
  const tabs = new PageTabManager({
    context,
    initialPage: main,
    initialPageId: randomUUID(),
    policy,
  });
  const busy = createMockPage({
    url: 'http://app.example.test/busy',
    onTitle: () => new Promise(() => {}),
  });
  context.emit('page', busy);
  const started = Date.now();
  const pages = await tabs.collectOpenPages({
    skipWait: true,
    activeTitle: 'Main',
  });
  const elapsed = Date.now() - started;
  assert.ok(
    elapsed < 3000,
    `collectOpenPages waited ${elapsed}ms on a wedged tab`,
  );
  const busySummary = pages?.find((p) => p.pageId === tabs.getPageId(busy));
  assert.ok(busySummary);
  assert.equal(busySummary.title, '');
  assert.equal(busySummary.switchable, true);
});
