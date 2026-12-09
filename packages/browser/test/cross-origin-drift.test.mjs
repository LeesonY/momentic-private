import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { validateContract } from '@localqa/contracts';
import {
  BrowserSessionImpl,
  PageTabManager,
  PolicyInterceptor,
  STABLE_REASON_CODES,
  SessionRecorder,
  ToolExecutor,
  WaitAndRecoveryManager,
  buildOriginSummarySnapshot,
  formatOriginSummaryUrl,
} from '../dist/index.js';

function createMockContext(browserConnected = true) {
  const emitter = new EventEmitter();
  const browser = {
    isConnected: () => browserConnected,
  };
  return {
    browser: () => browser,
    pages: () => [],
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
    close: async () => {},
  };
}

function createFakeElementHandle({
  text = 'Allowed Button',
  role = 'button',
  onClick,
  onPress,
  onFill,
  onHover,
} = {}) {
  return {
    getAttribute: async () => null,
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes("closest('form')")) {
        return { action: null, method: null, href: null };
      }
      if (src.includes("localName === 'select'")) {
        return true;
      }
      return { role, name: text, text };
    },
    isEditable: async () => true,
    click: async () => {
      if (onClick) await onClick();
    },
    press: async () => {
      if (onPress) await onPress();
    },
    fill: async () => {
      if (onFill) await onFill();
    },
    hover: async () => {
      if (onHover) await onHover();
    },
    selectOption: async () => {},
    waitForElementState: async () => {},
    dispose: async () => {},
  };
}

function createMockPage({
  url = 'http://app.example.test/home',
  title = 'App Home',
  context,
  onTitle,
  onGoto,
  onScreenshot,
  onWheel,
  onEvaluate,
  nodes = [
    {
      nodeId: 'btn-1',
      frameId: 'main',
      role: 'button',
      name: 'Go',
      text: 'Go',
      visible: true,
      enabled: true,
      bounds: { left: 10, top: 10, width: 80, height: 30 },
    },
  ],
} = {}) {
  const emitter = new EventEmitter();
  let currentUrl = url;
  let closed = false;
  let titleCalls = 0;
  let evaluateCalls = 0;
  let screenshotCalls = 0;
  let wheelCalls = 0;
  let locatorCalls = 0;

  const mockContext = context ?? createMockContext(true);

  const mainFrame = {
    url: () => currentUrl,
    name: () => '',
    page: () => page,
    parentFrame: () => null,
    isDetached: () => closed,
    evaluate: async (fn, arg) => {
      evaluateCalls++;
      if (onEvaluate) return onEvaluate(fn, arg, page);
      return null;
    },
    evaluateHandle: async (fn) => {
      evaluateCalls++;
      const src = String(fn);
      if (src.includes('targetUnchanged')) {
        return {
          evaluate: async (inner) => {
            const innerSrc = String(inner);
            if (innerSrc.includes('enterButton')) return {};
            if (innerSrc.includes('stop')) return undefined;
            return false;
          },
          dispose: async () => {},
        };
      }
      const elementHandle = createFakeElementHandle();
      return {
        evaluate: async (inner) => {
          const innerSrc = String(inner);
          if (innerSrc.includes('results')) {
            return {
              results: nodes.map((n) => ({ ...n, isSensitive: false })),
              truncated: false,
              modalBlocksSubframes: false,
              baseUri: currentUrl,
            };
          }
          if (innerSrc.includes('byNodeId')) {
            return elementHandle;
          }
          return null;
        },
        dispose: async () => {},
      };
    },
  };

  const page = {
    context: () => mockContext,
    url: () => currentUrl,
    isClosed: () => closed,
    mainFrame: () => mainFrame,
    frames: () => [mainFrame],
    viewportSize: () => ({ width: 1280, height: 720 }),
    title: async () => {
      titleCalls++;
      if (onTitle) return onTitle(page);
      return title;
    },
    goto: async (nextUrl) => {
      if (onGoto) return onGoto(nextUrl, page);
      currentUrl = nextUrl;
      emitter.emit('framenavigated', mainFrame);
      return {
        status: () => 200,
        url: () => currentUrl,
        frame: () => mainFrame,
        request: () => ({
          url: () => currentUrl,
          isNavigationRequest: () => true,
          redirectedFrom: () => null,
        }),
      };
    },
    screenshot: async () => {
      screenshotCalls++;
      if (onScreenshot) return onScreenshot(page);
      return Buffer.from('fake-png');
    },
    mouse: {
      wheel: async () => {
        wheelCalls++;
        if (onWheel) await onWheel(page);
      },
    },
    keyboard: {
      press: async () => {},
    },
    locator: () => {
      locatorCalls++;
      return {
        filter: () => ({
          waitFor: async () => {},
        }),
      };
    },
    evaluate: async (fn, arg) => {
      evaluateCalls++;
      if (onEvaluate) return onEvaluate(fn, arg, page);
      return { changed: false };
    },
    evaluateHandle: async (fn) => mainFrame.evaluateHandle(fn),
    waitForLoadState: async () => {},
    bringToFront: async () => {},
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
    _setUrl(nextUrl) {
      currentUrl = nextUrl;
    },
    _close() {
      closed = true;
      emitter.emit('close');
    },
    get _stats() {
      return {
        titleCalls,
        evaluateCalls,
        screenshotCalls,
        wheelCalls,
        locatorCalls,
      };
    },
  };

  return page;
}

function makeBaselineSnapshot(pageId, url = 'http://app.example.test/home') {
  return {
    snapshotId: randomUUID(),
    pageId,
    frameIds: ['main'],
    displayUrl: url,
    title: 'App Home',
    responseStatus: 200,
    capturedAt: new Date().toISOString(),
    stateVersion: 1,
    viewport: { width: 1280, height: 720 },
    nodes: [
      {
        nodeId: 'btn-1',
        frameId: 'main',
        role: 'button',
        name: 'Go',
        text: 'Go',
        visible: true,
        enabled: true,
        bounds: { left: 10, top: 10, width: 80, height: 30 },
      },
    ],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  };
}

test('PolicyInterceptor.checkActivePageOrigin enforces exact origins while exempting transitional pages and empty allowlists', () => {
  const policy = new PolicyInterceptor({
    allowedOrigins: [
      'http://127.0.0.1:4100',
      'https://sub.app.example.test:8443',
    ],
  });
  assert.equal(policy.hasAllowedOrigins(), true);

  // Allowed exact origins and subpaths
  for (const url of [
    'http://127.0.0.1:4100/',
    'http://127.0.0.1:4100/dashboard?tab=1#top',
    'https://sub.app.example.test:8443/settings',
    'blob:http://127.0.0.1:4100/1234-5678',
  ]) {
    assert.equal(policy.checkActivePageOrigin(url).allowed, true, url);
  }

  // Transitional pages follow existing rules and stay allowed
  for (const url of [
    '',
    'about:blank',
    'about:blank#hash',
    'about:blank?x=1',
    'about:srcdoc',
    'data:text/html,<h1>blank</h1>',
    'DATA:text/plain,ok',
    'chrome-error://chromewebdata/',
  ]) {
    assert.equal(policy.checkActivePageOrigin(url).allowed, true, url);
  }

  // Disallowed origins, alternate schemes/ports/subdomains, and non-HTTP schemes
  for (const url of [
    'http://127.0.0.1:4101/',
    'http://localhost:4100/',
    'https://127.0.0.1:4100/',
    'https://other.app.example.test:8443/',
    'https://sub.app.example.test/',
    'http://evil.example.test/secret?token=abc',
    'blob:https://evil.example.test/1234',
    'blob:null/1234',
    'file:///etc/passwd',
    'ftp://files.example.test/a',
    'javascript:alert(1)',
    'not-a-valid-url',
  ]) {
    const check = policy.checkActivePageOrigin(url);
    assert.equal(check.allowed, false, url);
    assert.equal(check.reasonCode, STABLE_REASON_CODES.TARGET_NOT_ALLOWED, url);
  }

  // Empty allowedOrigins allows HTTP(S) and blob active pages (backward compat)
  const openPolicy = new PolicyInterceptor({ allowedOrigins: [] });
  assert.equal(openPolicy.hasAllowedOrigins(), false);
  assert.equal(
    openPolicy.checkActivePageOrigin('http://127.0.0.1:9999/test').allowed,
    true,
  );
  assert.equal(
    openPolicy.checkActivePageOrigin('blob:https://any.test/123').allowed,
    true,
  );
  assert.equal(
    openPolicy.checkActivePageOrigin('file:///etc/passwd').allowed,
    false,
  );
});

test('formatOriginSummaryUrl and buildOriginSummarySnapshot never leak path, query, hash, title, or DOM', async () => {
  assert.equal(
    formatOriginSummaryUrl(
      'https://user:pass@evil.example.test:8443/secret/path?token=xyz#frag',
    ),
    'https://evil.example.test:8443',
  );
  assert.equal(
    formatOriginSummaryUrl('blob:https://evil.example.test/uuid-1'),
    'https://evil.example.test',
  );
  assert.equal(formatOriginSummaryUrl('blob:null/uuid-1'), 'blob:');
  assert.equal(formatOriginSummaryUrl('file:///etc/passwd'), 'file:');
  assert.equal(formatOriginSummaryUrl('about:blank'), 'about:blank');
  assert.equal(formatOriginSummaryUrl('not-a-url'), '[non-http]');

  const context = createMockContext(true);
  const evilPage = createMockPage({
    url: 'https://evil.example.test/private/bank?acct=999',
    title: 'SUPER SECRET BANK TITLE',
    context,
  });
  const allowedTab = createMockPage({
    url: 'http://app.example.test/home',
    title: 'Allowed Home',
    context,
  });
  const evilId = randomUUID();
  const policy = new PolicyInterceptor({
    allowedOrigins: ['http://app.example.test'],
  });
  const tabs = new PageTabManager({
    context,
    initialPage: evilPage,
    initialPageId: evilId,
    policy,
  });
  context.emit('page', allowedTab);

  const summary = await buildOriginSummarySnapshot(evilPage, {
    pageId: evilId,
    stateVersion: 4,
    collectOpenPages: (opts) => tabs.collectOpenPages(opts),
  });

  assert.equal(validateContract('BrowserSnapshot', summary).success, true);
  assert.equal(summary.displayUrl, 'https://evil.example.test');
  assert.equal(summary.title, '');
  assert.equal(summary.responseStatus, null);
  assert.deepEqual(summary.nodes, []);
  assert.deepEqual(summary.networkSummary, []);
  assert.deepEqual(summary.consoleSummary, []);
  assert.equal(summary.redacted, true);
  assert.equal(evilPage._stats.titleCalls, 0);
  assert.equal(evilPage._stats.evaluateCalls, 0);

  // openPages exposes the switchable allowed tab for switch_page escape while keeping evilPage redacted.
  assert.ok(Array.isArray(summary.openPages));
  assert.equal(summary.openPages.length, 2);
  const evilSummary = summary.openPages.find((p) => p.pageId === evilId);
  const allowedSummary = summary.openPages.find((p) => p.pageId !== evilId);
  assert.equal(evilSummary?.displayUrl, 'https://evil.example.test');
  assert.equal(evilSummary?.title, '');
  assert.equal(evilSummary?.switchable, false);
  assert.equal(allowedSummary?.switchable, true);
  assert.equal(allowedSummary?.title, 'Allowed Home');
});

test('ToolExecutor pre-action guard denies in-page tools on drifted page with origin summary, while allowing navigate/switch_page/meta tools', async () => {
  const executor = new ToolExecutor();
  const context = createMockContext(true);
  const tab1Id = randomUUID();
  const page = createMockPage({
    url: 'https://evil.example.test/secret/vault?key=TOPSECRET',
    title: 'TOP SECRET VAULT',
    context,
  });
  const allowedTab = createMockPage({
    url: 'http://app.example.test/safe',
    title: 'Safe Tab',
    context,
  });
  const policy = new PolicyInterceptor({
    mode: 'full',
    allowedOrigins: ['http://app.example.test'],
  });
  const tabs = new PageTabManager({
    context,
    initialPage: page,
    initialPageId: tab1Id,
    policy,
  });
  context.emit('page', allowedTab);
  const allowedTabId = tabs.getPageId(allowedTab);

  const recorder = new SessionRecorder({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
  });
  const waiter = new WaitAndRecoveryManager();
  const baseline = makeBaselineSnapshot(tab1Id);
  const target = {
    snapshotId: baseline.snapshotId,
    pageId: tab1Id,
    frameId: 'main',
    nodeId: 'btn-1',
  };

  let screenshotCalls = 0;
  const makeCtx = () => ({
    page: tabs.activePage,
    pageId: tabs.activePageId,
    getPage: (id) => tabs.getPageById(id),
    stateVersion: 2,
    currentSnapshot: baseline,
    policy,
    recorder,
    waiter,
    captureScreenshot: async () => {
      screenshotCalls++;
      return {
        id: randomUUID(),
        projectId: randomUUID(),
        runId: randomUUID(),
        kind: 'screenshot',
        mediaType: 'image/png',
        sizeBytes: 8,
        sha256: 'a'.repeat(64),
        contentUrl: 'file:///tmp/fake.png',
        createdAt: new Date().toISOString(),
      };
    },
    collectOpenPages: (opts) => tabs.collectOpenPages(opts),
    switchPage: (id, opts) => tabs.switchPage(id, opts),
    reconcileActivePage: () => tabs.reconcileActivePage(),
    restoreActivePage: (id) => tabs.restoreActivePage(id),
  });

  const deniedCalls = [
    { name: 'observe', args: {} },
    { name: 'capture', args: { pageId: tab1Id, reason: 'check' } },
    { name: 'click', args: { target } },
    { name: 'hover', args: { target } },
    { name: 'type_text', args: { target, text: 'hello' } },
    { name: 'select_option', args: { target, value: 'v1' } },
    { name: 'press', args: { target, key: 'Enter' } },
    {
      name: 'scroll',
      args: { pageId: tab1Id, direction: 'down', pixels: 100 },
    },
    {
      name: 'wait_for',
      args: { pageId: tab1Id, condition: 'dom_ready', timeoutMs: 500 },
    },
    { name: 'inspect_network', args: { pageId: tab1Id, limit: 10 } },
    { name: 'assert_criterion', args: { criterionId: 'crit-1' } },
  ];

  for (const call of deniedCalls) {
    const { result, snapshot } = await executor.execute(call, makeCtx());
    assert.equal(result.status, 'denied', `${call.name} must be denied`);
    assert.equal(
      result.reasonCode,
      STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
      `${call.name} must return TARGET_NOT_ALLOWED`,
    );
    assert.deepEqual(result.evidenceRefs, []);
    assert.equal(typeof result.data.reason, 'string');
    assert.match(result.data.reason, /https:\/\/evil\.example\.test/);
    assert.match(result.data.reason, /navigate/);
    assert.doesNotMatch(result.data.reason, /secret|vault|TOPSECRET/i);
    assert.equal(result.data.snapshot.displayUrl, 'https://evil.example.test');
    assert.equal(result.data.snapshot.title, '');
    assert.deepEqual(result.data.snapshot.nodes, []);
    assert.equal(snapshot.displayUrl, 'https://evil.example.test');
    const serialized = JSON.stringify(result);
    assert.doesNotMatch(serialized, /TOP SECRET VAULT|TOPSECRET|vault/i);
  }

  // Zero cross-origin DOM, title, screenshot, or wheel touches.
  assert.equal(page._stats.titleCalls, 0);
  assert.equal(page._stats.evaluateCalls, 0);
  assert.equal(page._stats.wheelCalls, 0);
  assert.equal(screenshotCalls, 0);

  // Meta tools stay allowed even when drifted.
  const finish = await executor.execute(
    { name: 'finish_case', args: { summary: 'Done', gaps: ['cross-origin'] } },
    makeCtx(),
  );
  assert.equal(finish.result.status, 'succeeded');

  // Escape 1: switch_page back to allowed tab succeeds.
  const switched = await executor.execute(
    { name: 'switch_page', args: { pageId: allowedTabId } },
    makeCtx(),
  );
  assert.equal(switched.result.status, 'succeeded');
  assert.equal(switched.result.data.displayUrl, 'http://app.example.test/safe');
  assert.equal(tabs.activePageId, allowedTabId);

  // Restore drifted tab as active to verify Escape 2: navigate back to allowed URL succeeds.
  tabs.restoreActivePage(tab1Id);
  const escaped = await executor.execute(
    { name: 'navigate', args: { url: 'http://app.example.test/recovered' } },
    makeCtx(),
  );
  assert.equal(escaped.result.status, 'succeeded');
  assert.equal(
    escaped.result.data.displayUrl,
    'http://app.example.test/recovered',
  );
});

test('ToolExecutor navigate redirect to cross-origin short-circuits before settle/DOM and same-origin restrictedPath returns POLICY_DENIED with origin summary', async () => {
  const executor = new ToolExecutor();
  const pageId = randomUUID();
  const recorder = new SessionRecorder({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
  });
  const waiter = new WaitAndRecoveryManager();

  // Case A: HTTP 302 to cross-origin
  const pageA = createMockPage({
    url: 'http://app.example.test/home',
    title: 'Evil Secret Page',
    onGoto: async (_url, p) => {
      p._setUrl('https://evil.example.test/leaked-path?token=999');
      return {
        status: () => 200,
        url: () => 'https://evil.example.test/leaked-path?token=999',
        frame: () => p.mainFrame(),
        request: () => ({
          url: () => 'https://evil.example.test/leaked-path?token=999',
          isNavigationRequest: () => true,
          redirectedFrom: () => null,
        }),
      };
    },
  });
  const policyA = new PolicyInterceptor({
    mode: 'non_submitting',
    allowedOrigins: ['http://app.example.test'],
  });
  const resA = await executor.execute(
    { name: 'navigate', args: { url: 'http://app.example.test/go-external' } },
    {
      page: pageA,
      pageId,
      stateVersion: 1,
      currentSnapshot: makeBaselineSnapshot(pageId),
      policy: policyA,
      recorder,
      waiter,
      captureScreenshot: async () => {
        throw new Error('unexpected');
      },
    },
  );
  assert.equal(resA.result.status, 'denied');
  assert.equal(resA.result.reasonCode, STABLE_REASON_CODES.TARGET_NOT_ALLOWED);
  assert.equal(
    resA.result.data.snapshot.displayUrl,
    'https://evil.example.test',
  );
  assert.equal(resA.result.data.snapshot.title, '');
  assert.deepEqual(resA.result.data.snapshot.nodes, []);
  assert.equal(resA.result.data.snapshot.responseStatus, null);
  assert.equal(pageA._stats.titleCalls, 0);
  assert.equal(pageA._stats.evaluateCalls, 0);
  assert.doesNotMatch(JSON.stringify(resA.result), /leaked-path|Evil Secret/i);

  // Case B: HTTP 302 to same-origin restrictedPath in non_submitting mode -> POLICY_DENIED
  const pageB = createMockPage({
    url: 'http://app.example.test/home',
    title: 'Delete Secret',
    onGoto: async (_url, p) => {
      p._setUrl('http://app.example.test/api/records/delete?id=42');
      return {
        status: () => 200,
        url: () => 'http://app.example.test/api/records/delete?id=42',
        frame: () => p.mainFrame(),
        request: () => ({
          url: () => 'http://app.example.test/api/records/delete?id=42',
          isNavigationRequest: () => true,
          redirectedFrom: () => null,
        }),
      };
    },
  });
  const resB = await executor.execute(
    {
      name: 'navigate',
      args: { url: 'http://app.example.test/go-restricted' },
    },
    {
      page: pageB,
      pageId,
      stateVersion: 1,
      currentSnapshot: makeBaselineSnapshot(pageId),
      policy: policyA,
      recorder,
      waiter,
      captureScreenshot: async () => {
        throw new Error('unexpected');
      },
    },
  );
  assert.equal(resB.result.status, 'denied');
  assert.equal(resB.result.reasonCode, STABLE_REASON_CODES.POLICY_DENIED);
  assert.equal(resB.result.data.snapshot.displayUrl, 'http://app.example.test');
  assert.equal(resB.result.data.snapshot.title, '');
  assert.deepEqual(resB.result.data.snapshot.nodes, []);
  assert.equal(pageB._stats.titleCalls, 0);
  assert.equal(pageB._stats.evaluateCalls, 0);
});

test('ToolExecutor TOCTOU guards catch drift during observe capture and discard screenshot on drift during capture', async () => {
  const executor = new ToolExecutor();
  const pageId = randomUUID();
  const policy = new PolicyInterceptor({
    allowedOrigins: ['http://app.example.test'],
  });
  const recorder = new SessionRecorder({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
  });
  let discarded = 0;
  recorder.discardScreenshotArtifact = () => {
    discarded++;
  };
  const waiter = new WaitAndRecoveryManager();

  // 1. Mid-observe drift during page.title()
  const observePage = createMockPage({
    url: 'http://app.example.test/home',
    onTitle: async (p) => {
      p._setUrl('https://evil.example.test/toctou-secret');
      return 'TOCTOU SECRET TITLE';
    },
  });
  const obsRes = await executor.execute(
    { name: 'observe', args: {} },
    {
      page: observePage,
      pageId,
      stateVersion: 1,
      currentSnapshot: makeBaselineSnapshot(pageId),
      policy,
      recorder,
      waiter,
      captureScreenshot: async () => {
        throw new Error('unexpected');
      },
    },
  );
  assert.equal(obsRes.result.status, 'denied');
  assert.equal(
    obsRes.result.reasonCode,
    STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
  );
  assert.equal(
    obsRes.result.data.snapshot.displayUrl,
    'https://evil.example.test',
  );
  assert.equal(obsRes.result.data.snapshot.title, '');
  assert.deepEqual(obsRes.result.data.snapshot.nodes, []);
  assert.doesNotMatch(JSON.stringify(obsRes.result), /TOCTOU SECRET/);

  // 2. Mid-capture drift during screenshot -> artifact discarded, denied with empty evidenceRefs
  const capturePage = createMockPage({
    url: 'http://app.example.test/home',
  });
  const capRes = await executor.execute(
    { name: 'capture', args: { pageId, reason: 'evidence' } },
    {
      page: capturePage,
      pageId,
      stateVersion: 1,
      currentSnapshot: makeBaselineSnapshot(pageId),
      policy,
      recorder,
      waiter,
      captureScreenshot: async () => {
        capturePage._setUrl('https://evil.example.test/during-shot');
        return {
          id: randomUUID(),
          projectId: randomUUID(),
          runId: randomUUID(),
          kind: 'screenshot',
          mediaType: 'image/png',
          sizeBytes: 10,
          sha256: 'b'.repeat(64),
          contentUrl: 'file:///tmp/discarded.png',
          createdAt: new Date().toISOString(),
        };
      },
    },
  );
  assert.equal(capRes.result.status, 'denied');
  assert.equal(
    capRes.result.reasonCode,
    STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
  );
  assert.deepEqual(capRes.result.evidenceRefs, []);
  assert.equal(discarded, 1);
  assert.equal(
    capRes.result.data.snapshot.displayUrl,
    'https://evil.example.test',
  );
});

test('BrowserSessionImpl direct entrypoints block cross-origin drift outside private auth and fully exempt SSO private authentication', async () => {
  const context = createMockContext(true);
  const page = createMockPage({
    url: 'https://sso.external.test/oauth/login?client=123',
    title: 'SSO Identity Provider',
    context,
  });
  const pageId = randomUUID();
  const session = new BrowserSessionImpl(
    randomUUID(),
    {
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: ['http://app.example.test'],
      mode: 'non_submitting',
    },
    context,
    page,
    pageId,
  );

  // 1. Outside private auth: getSnapshot returns origin summary (zero DOM/title reads)
  const deniedSnap = await session.getSnapshot({ forceFresh: true });
  assert.equal(deniedSnap.displayUrl, 'https://sso.external.test');
  assert.equal(deniedSnap.title, '');
  assert.deepEqual(deniedSnap.nodes, []);
  assert.equal(page._stats.titleCalls, 0);
  assert.equal(page._stats.evaluateCalls, 0);

  // captureScreenshot rejects with TARGET_NOT_ALLOWED and never takes a screenshot
  await assert.rejects(
    () => session.captureScreenshot(),
    (err) => err?.code === STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
  );
  assert.equal(page._stats.screenshotCalls, 0);

  // waitForReadableBody returns false without touching DOM locator
  assert.equal(await session.waitForReadableBody(200), false);
  assert.equal(page._stats.locatorCalls, 0);

  // 2. During SSO private authentication: all direct entrypoints & executor observe/navigate work
  session.beginPrivateAuthentication();
  const ssoSnap = await session.getSnapshot({ forceFresh: true });
  assert.equal(
    ssoSnap.displayUrl,
    'https://sso.external.test/oauth/login?client=123',
  );
  assert.equal(ssoSnap.title, 'SSO Identity Provider');
  assert.equal(ssoSnap.nodes.length, 1);

  const ssoObserve = await session.executeTool({ name: 'observe', args: {} });
  assert.equal(ssoObserve.status, 'succeeded');
  assert.equal(ssoObserve.data.title, 'SSO Identity Provider');

  assert.equal(await session.waitForReadableBody(200), true);
  assert.ok(page._stats.locatorCalls >= 1);

  // 3. After endPrivateAuthentication(): protection resumes immediately
  session.endPrivateAuthentication();
  const titleCallsBefore = page._stats.titleCalls;
  const evalCallsBefore = page._stats.evaluateCalls;
  const postAuthObserve = await session.executeTool({
    name: 'observe',
    args: {},
  });
  assert.equal(postAuthObserve.status, 'denied');
  assert.equal(
    postAuthObserve.reasonCode,
    STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
  );
  assert.equal(
    postAuthObserve.data.snapshot.displayUrl,
    'https://sso.external.test',
  );
  assert.equal(postAuthObserve.data.snapshot.title, '');
  assert.deepEqual(postAuthObserve.data.snapshot.nodes, []);
  assert.equal(page._stats.titleCalls, titleCallsBefore);
  assert.equal(page._stats.evaluateCalls, evalCallsBefore);

  // Navigating back to allowed origin restores normal operation.
  const back = await session.executeTool({
    name: 'navigate',
    args: { url: 'http://app.example.test/dashboard' },
  });
  assert.equal(back.status, 'succeeded');
  assert.equal(back.data.displayUrl, 'http://app.example.test/dashboard');
});

test('ToolExecutor preserves disconnect/missing-page priority, blocks null-baseline cross-origin reads, catches post-scroll drift, and redacts auth values in denied payloads', async () => {
  const executor = new ToolExecutor();
  const pageId = randomUUID();
  const policy = new PolicyInterceptor({
    allowedOrigins: ['http://app.example.test'],
  });
  const recorder = new SessionRecorder({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
  });
  const waiter = new WaitAndRecoveryManager();

  // 1. Disconnected browser on a cross-origin URL still reports BROWSER_UNAVAILABLE first across observe/click/assert_criterion
  const disconnectedCtx = createMockContext(false);
  const disconnectedPage = createMockPage({
    url: 'https://evil.example.test/secret',
    context: disconnectedCtx,
  });
  disconnectedPage.mainFrame().evaluateHandle = async () => {
    throw new Error('Target page, context or browser has been closed');
  };
  const discBaseline = makeBaselineSnapshot(pageId);
  const discRes = await executor.execute(
    { name: 'observe', args: {} },
    {
      page: disconnectedPage,
      pageId,
      stateVersion: 1,
      currentSnapshot: null,
      policy,
      recorder,
      waiter,
      captureScreenshot: async () => {
        throw new Error('Target page, context or browser has been closed');
      },
    },
  );
  assert.equal(discRes.result.status, 'failed');
  assert.equal(
    discRes.result.reasonCode,
    STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );
  assert.equal(discRes.snapshot.displayUrl, 'https://evil.example.test');
  assert.equal(disconnectedPage._stats.titleCalls, 0);
  assert.equal(disconnectedPage._stats.evaluateCalls, 0);

  const discClickRes = await executor.execute(
    {
      name: 'click',
      args: {
        target: {
          snapshotId: discBaseline.snapshotId,
          pageId,
          frameId: 'main',
          nodeId: 'btn-1',
        },
      },
    },
    {
      page: disconnectedPage,
      pageId,
      stateVersion: 1,
      currentSnapshot: discBaseline,
      policy,
      recorder,
      waiter,
      captureScreenshot: async () => {
        throw new Error('Target page, context or browser has been closed');
      },
    },
  );
  assert.equal(discClickRes.result.status, 'failed');
  assert.equal(
    discClickRes.result.reasonCode,
    STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );

  const discCriterionRes = await executor.execute(
    { name: 'assert_criterion', args: { criterionId: 'crit-disc' } },
    {
      page: disconnectedPage,
      pageId,
      stateVersion: 1,
      currentSnapshot: discBaseline,
      policy,
      recorder,
      waiter,
      captureScreenshot: async () => {
        throw new Error('Target page, context or browser has been closed');
      },
    },
  );
  assert.equal(discCriterionRes.result.status, 'failed');
  assert.equal(
    discCriterionRes.result.reasonCode,
    STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );

  // Unrelated driver error mentioning TARGET_NOT_ALLOWED as substring must NOT be misclassified as cross-origin denial
  const substringErrPage = createMockPage({
    url: 'http://app.example.test/ok',
    onWheel: async () => {
      throw new Error('driver echoed text: TARGET_NOT_ALLOWED in DOM');
    },
  });
  const substringErrRes = await executor.execute(
    { name: 'scroll', args: { pageId, direction: 'down', pixels: 100 } },
    {
      page: substringErrPage,
      pageId,
      stateVersion: 1,
      currentSnapshot: discBaseline,
      policy,
      recorder,
      waiter,
      captureScreenshot: async () => {
        throw new Error('unexpected');
      },
    },
  );
  assert.equal(substringErrRes.result.status, 'failed');
  assert.equal(
    substringErrRes.result.reasonCode,
    STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
  );

  // 2. Null baseline on live cross-origin page: even invalid tool call never reads DOM/title
  const coldEvilPage = createMockPage({
    url: 'https://evil.example.test/cold-start?secret=1',
    title: 'COLD SECRET',
  });
  const badRes = await executor.execute(
    { name: 'evaluate', args: { script: '1+1' } },
    {
      page: coldEvilPage,
      pageId,
      stateVersion: 1,
      currentSnapshot: null,
      policy,
      recorder,
      waiter,
      captureScreenshot: async () => {
        throw new Error('unexpected');
      },
    },
  );
  assert.equal(badRes.result.status, 'denied');
  assert.equal(badRes.result.reasonCode, STABLE_REASON_CODES.POLICY_DENIED);
  assert.equal(badRes.snapshot.displayUrl, 'https://evil.example.test');
  assert.equal(badRes.snapshot.title, '');
  assert.equal(coldEvilPage._stats.titleCalls, 0);
  assert.equal(coldEvilPage._stats.evaluateCalls, 0);

  // 3. Post-scroll cross-origin drift is caught before snapshot capture
  const scrollPage = createMockPage({
    url: 'http://app.example.test/list',
    title: 'Post-scroll Evil Title',
    onWheel: async (p) => {
      p._setUrl('https://evil.example.test/after-scroll');
    },
  });
  const scrollRes = await executor.execute(
    { name: 'scroll', args: { pageId, direction: 'down', pixels: 200 } },
    {
      page: scrollPage,
      pageId,
      stateVersion: 1,
      currentSnapshot: makeBaselineSnapshot(pageId),
      policy,
      recorder,
      waiter,
      captureScreenshot: async () => {
        throw new Error('unexpected');
      },
    },
  );
  assert.equal(scrollRes.result.status, 'denied');
  assert.equal(
    scrollRes.result.reasonCode,
    STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
  );
  assert.equal(
    scrollRes.result.data.snapshot.displayUrl,
    'https://evil.example.test',
  );
  assert.equal(scrollPage._stats.titleCalls, 0);
  assert.equal(scrollPage._stats.evaluateCalls, 0);

  // 4. BrowserSessionImpl redacts remembered auth values inside denied { reason, snapshot }
  const secretToken = 'SecretAuthToken_987654321';
  const redactionCtx = createMockContext(true);
  const tab1 = createMockPage({
    url: 'https://evil.example.test/drift',
    context: redactionCtx,
  });
  const tab2 = createMockPage({
    url: `http://app.example.test/account?u=${secretToken}`,
    title: `Profile ${secretToken}`,
    context: redactionCtx,
  });
  const session = new BrowserSessionImpl(
    randomUUID(),
    {
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: ['http://app.example.test'],
    },
    redactionCtx,
    tab1,
    randomUUID(),
  );
  session.rememberAuthenticationValue(secretToken);
  redactionCtx.emit('page', tab2);
  const deniedWithTabs = await session.executeTool({
    name: 'observe',
    args: {},
  });
  assert.equal(deniedWithTabs.status, 'denied');
  assert.equal(
    deniedWithTabs.reasonCode,
    STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
  );
  assert.doesNotMatch(JSON.stringify(deniedWithTabs), new RegExp(secretToken));
  assert.equal(deniedWithTabs.data.snapshot.openPages?.length, 2);
});
