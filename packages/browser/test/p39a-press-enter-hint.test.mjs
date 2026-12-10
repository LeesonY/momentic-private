import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
  BrowserSessionImpl,
  PolicyInterceptor,
  SessionRecorder,
  ToolExecutor,
  WaitAndRecoveryManager,
  collectPollingSignatures,
  getPressNoEffectHint,
  inspectedTargetMetadata,
  isLikelyNoiseOrHeartbeatUrl,
  markPressNoEffectHint,
  normalizePollingSignature,
} from '../dist/index.js';

const ORIGIN = 'https://app.p39a.test';

function makeIds() {
  return {
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
  };
}

function makeRequest(
  page,
  {
    method = 'GET',
    url = `${ORIGIN}/api/list`,
    resourceType = 'xhr',
    isNavigation = false,
    postData = null,
    finishImmediately = true,
  } = {},
) {
  const req = {
    url: () => url,
    method: () => method,
    resourceType: () => resourceType,
    isNavigationRequest: () => isNavigation,
    postData: () => postData,
    frame: () => page.mainFrame(),
    redirectedFrom: () => null,
    failure: () => null,
  };
  page.emit('request', req);
  if (finishImmediately) {
    page.emit('requestfinished', req);
  }
  return {
    req,
    finish: () => page.emit('requestfinished', req),
    fail: () => page.emit('requestfailed', req),
  };
}

function createPressHarness({
  nodes,
  postNodes = null,
  elementTag = 'input',
  elementValue = '张三',
  structuralMutations = 0,
  displayUrl = `${ORIGIN}/logs`,
  postDisplayUrl = displayUrl,
  mode = 'full',
  onPress = null,
  onClick = null,
  idlePollingSignatures = new Set(),
  preNetworkEntries = [],
  dialogsAfter = undefined,
} = {}) {
  const pageId = randomUUID();
  const context = new EventEmitter();
  const pages = [];
  let closed = false;
  context.pages = () => pages;
  context.isClosed = () => closed;
  context.close = async () => {
    closed = true;
    context.emit('close');
  };

  let currentUrl = displayUrl;
  let capturedCount = 0;
  let clickCount = 0;
  let pressCount = 0;

  const targetNode = nodes[0];
  const element = {
    isConnected: true,
    tagName: elementTag.toUpperCase(),
    localName: elementTag.toLowerCase(),
    value: elementValue,
    closest: () => null,
    matches: () => false,
    getAttribute: () => null,
  };

  class FakeHandle {
    constructor(value) {
      this.value = value;
    }
    async evaluate(fn, arg) {
      return fn(this.value, arg instanceof FakeHandle ? arg.value : arg);
    }
    async evaluateHandle(fn, arg) {
      return new FakeHandle(await this.evaluate(fn, arg));
    }
    asElement() {
      return this.value === element ? surface : null;
    }
    async dispose() {}
  }

  const surface = Object.assign(new FakeHandle(element), {
    isEnabled: async () => true,
    isVisible: async () => true,
    getAttribute: async (name) => element.getAttribute(name),
    async click() {
      clickCount += 1;
      onClick?.();
    },
    async press(key) {
      pressCount += 1;
      await onPress?.(key, page, {
        setUrl(next) {
          currentUrl = next;
        },
        setStructural(next) {
          probeStructural = next;
        },
      });
    },
  });

  let probeStructural = structuralMutations;

  const locator = () => ({
    evaluateAll: async (fn) => fn([element], element),
    count: async () => 1,
  });

  const frame = {
    url: () => currentUrl,
    page: () => page,
    isDetached: () => false,
    locator,
    getByRole: locator,
    getByLabel: locator,
    getByPlaceholder: locator,
    getByText: locator,
    async evaluateHandle(_fn, args) {
      if (args) {
        const snapshotNodes =
          capturedCount > 0 && postNodes
            ? typeof postNodes === 'function'
              ? postNodes()
              : postNodes
            : nodes;
        capturedCount += 1;
        return new FakeHandle({
          results: snapshotNodes.map((n) => ({ ...n })),
          truncated: false,
          byNodeId: new Map([[targetNode.nodeId, element]]),
        });
      }
      return new FakeHandle({
        changed: () => false,
        enterButton: () => null,
        stop() {},
      });
    },
  };

  const page = Object.assign(new EventEmitter(), {
    context: () => context,
    url: () => currentUrl,
    title: async () => '操作日志',
    viewportSize: () => ({ width: 1280, height: 720 }),
    frames: () => [frame],
    mainFrame: () => frame,
    isClosed: () => closed,
    async evaluate(fn, probe) {
      return probe.evaluate(fn);
    },
    async evaluateHandle() {
      return new FakeHandle({
        state: () => ({
          structural: probeStructural,
          lastAt: 0,
          now: 500,
        }),
        stop() {},
      });
    },
    keyboard: {
      async press(key) {
        pressCount += 1;
        await onPress?.(key, page, {
          setUrl(next) {
            currentUrl = next;
          },
          setStructural(next) {
            probeStructural = next;
          },
        });
      },
    },
  });
  pages.push(page);

  const recorder = new SessionRecorder(makeIds());
  for (const entry of preNetworkEntries) {
    recorder.networkEntries.push(entry);
  }
  if (dialogsAfter && dialogsAfter.length > 0) {
    const origTakeDialogs = recorder.takeDialogs.bind(recorder);
    let dialogServed = false;
    recorder.takeDialogs = (p) => {
      if (capturedCount > 1 && !dialogServed) {
        dialogServed = true;
        return dialogsAfter;
      }
      return origTakeDialogs(p);
    };
  }

  const waiter = new WaitAndRecoveryManager();
  const origBeginDom = waiter.beginDomSettle.bind(waiter);
  waiter.beginDomSettle = (p, opts = {}) =>
    origBeginDom(p, { ...opts, quietMs: 0, maxMs: 50 });

  const policy = new PolicyInterceptor({
    mode,
    allowedOrigins: [ORIGIN],
  });

  const executor = new ToolExecutor();

  const initialSnapshot = {
    snapshotId: randomUUID(),
    pageId,
    frameIds: ['main'],
    displayUrl,
    title: '操作日志',
    responseStatus: 200,
    capturedAt: new Date().toISOString(),
    stateVersion: 1,
    viewport: { width: 1280, height: 720 },
    nodes: nodes.map((n) => ({ ...n })),
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  };

  const ctx = {
    page,
    pageId,
    stateVersion: 1,
    currentSnapshot: initialSnapshot,
    policy,
    recorder,
    captureScreenshot: async () => {
      throw new Error('not used');
    },
    waiter,
    getIdlePollingSignatures: () => idlePollingSignatures,
  };

  // Seed initial snapshot registry/witness via observe so resolveTarget works cleanly.
  return {
    pageId,
    page,
    context,
    recorder,
    waiter,
    policy,
    executor,
    ctx,
    getClickCount: () => clickCount,
    getPressCount: () => pressCount,
    setPostDisplayUrl: (next) => {
      currentUrl = next;
    },
    async primeSnapshot() {
      const observed = await executor.execute(
        { name: 'observe', args: { pageId } },
        ctx,
      );
      assert.equal(observed.result.status, 'succeeded');
      ctx.currentSnapshot = observed.snapshot;
      if (postDisplayUrl !== displayUrl) {
        // Post URL will be updated inside onPress or explicitly.
      }
      return observed.snapshot;
    },
    targetFor(nodeId, frameId = 'main') {
      return {
        snapshotId: ctx.currentSnapshot.snapshotId,
        pageId,
        frameId,
        nodeId,
      };
    },
  };
}

test('normalizePollingSignature strips cache-busting params and sorts remaining params', () => {
  assert.equal(
    normalizePollingSignature(
      'get',
      'https://app.test/api/notices?_t=1700001&b=2&a=1&nonce=xyz#hash',
    ),
    'GET https://app.test/api/notices?a=1&b=2',
  );
  assert.equal(
    normalizePollingSignature(
      'GET',
      'https://app.test/api/notices?a=1&ts=999&timestamp=888&t=1&_=2&rand=3&r=4&b=2',
    ),
    'GET https://app.test/api/notices?a=1&b=2',
  );
  assert.equal(
    normalizePollingSignature(
      'POST',
      'https://app.test/api/search?keyword=%E5%BC%A0%E4%B8%89&_t=123',
    ),
    'POST https://app.test/api/search?keyword=%E5%BC%A0%E4%B8%89',
  );
  assert.equal(normalizePollingSignature('GET', 'data:text/plain,hello'), null);
  assert.equal(normalizePollingSignature('GET', 'not-a-valid-url'), null);
});

test('isLikelyNoiseOrHeartbeatUrl matches heartbeat/telemetry/unread polling without false positives on business endpoints', () => {
  const noiseUrls = [
    'https://app.test/api/heartbeat',
    'https://app.test/healthz',
    'https://app.test/livez',
    'https://app.test/readyz',
    'https://app.test/api/ping',
    'https://app.test/api/keep-alive',
    'https://app.test/api/keepAlive',
    'https://app.test/api/session_check',
    'https://app.test/api/refreshToken',
    'https://app.test/api/getUnreadCount',
    'https://app.test/api/unread-msg',
    'https://app.test/api/unread_notice',
    'https://app.test/api/notice-count',
    'https://app.test/api/messageCount',
    'https://app.test/api/poll?page=1',
    'https://app.test/api/polling',
    'https://app.test/metrics',
    'https://app.test/api/telemetry',
    'https://analytics.app.test/v1/events',
    'https://app.test/api/track',
    'https://app.test/api/tracking',
    'https://app.test/api/beacon',
    'https://app.test/g/collect',
    'https://sentry.app.test/api/1/envelope/',
    'https://app.test/api/apm/span',
    'https://app.test/rum/report',
    'https://app.test/sockjs-node/info',
    'https://app.test/__vite_ping',
    'https://app.test/assets/app.abcd1234.hot-update.json',
  ];
  for (const url of noiseUrls) {
    assert.equal(
      isLikelyNoiseOrHeartbeatUrl(url),
      true,
      `expected noise match for ${url}`,
    );
  }

  const businessUrls = [
    'https://app.test/api/audit-logs/list?page=1',
    'https://app.test/api/orders/search?q=alice',
    'https://app.test/api/shipping/orders',
    'https://app.test/api/mapping/rules',
    'https://app.test/api/forum/topics',
    'https://app.test/api/apollo/query',
    'https://app.test/api/collections/list',
    'data:text/plain,heartbeat',
  ];
  for (const url of businessUrls) {
    assert.equal(
      isLikelyNoiseOrHeartbeatUrl(url),
      false,
      `expected business URL not to be noise: ${url}`,
    );
  }
});

test('collectPollingSignatures never misclassifies a single [REQ]+[200] or [REQ]+[FAILED] as polling, but detects >=2 [REQ] within 60s and idle signatures', () => {
  const now = Date.parse('2026-12-11T05:00:00.000Z');
  const recentAt = (offsetMs) => new Date(now - offsetMs).toISOString();

  const rawNetwork = [
    // Single normal request: [REQ] + [200] must count as 1, NOT 2!
    {
      at: recentAt(5_000),
      method: 'GET',
      url: `${ORIGIN}/api/logs?page=1&_t=100`,
      status: null,
      failed: false,
      resourceType: 'xhr',
    },
    {
      at: recentAt(4_900),
      method: 'GET',
      url: `${ORIGIN}/api/logs?page=1&_t=100`,
      status: 200,
      failed: false,
      resourceType: 'xhr',
    },
    // Single failed request: [REQ] + [FAILED] must count as 1, NOT 2!
    {
      at: recentAt(6_000),
      method: 'GET',
      url: `${ORIGIN}/api/retry-once`,
      status: null,
      failed: false,
      resourceType: 'fetch',
    },
    {
      at: recentAt(5_900),
      method: 'GET',
      url: `${ORIGIN}/api/retry-once`,
      status: null,
      failed: true,
      resourceType: 'fetch',
    },
    // Actual polling: 2 [REQ] entries within 60s with different cache-bust params.
    {
      at: recentAt(25_000),
      method: 'GET',
      url: `${ORIGIN}/api/status?scope=all&_t=1001`,
      status: null,
      failed: false,
      resourceType: 'xhr',
    },
    {
      at: recentAt(24_900),
      method: 'GET',
      url: `${ORIGIN}/api/status?scope=all&_t=1001`,
      status: 200,
      failed: false,
      resourceType: 'xhr',
    },
    {
      at: recentAt(10_000),
      method: 'GET',
      url: `${ORIGIN}/api/status?scope=all&nonce=abc`,
      status: null,
      failed: false,
      resourceType: 'xhr',
    },
    // Stale >60s entries should be ignored.
    {
      at: recentAt(90_000),
      method: 'GET',
      url: `${ORIGIN}/api/old-endpoint`,
      status: null,
      failed: false,
      resourceType: 'xhr',
    },
    {
      at: recentAt(80_000),
      method: 'GET',
      url: `${ORIGIN}/api/old-endpoint`,
      status: null,
      failed: false,
      resourceType: 'xhr',
    },
    // OPTIONS preflights ignored.
    {
      at: recentAt(5_000),
      method: 'OPTIONS',
      url: `${ORIGIN}/api/logs?page=1`,
      status: null,
      failed: false,
      resourceType: 'xhr',
    },
    {
      at: recentAt(4_000),
      method: 'OPTIONS',
      url: `${ORIGIN}/api/logs?page=1`,
      status: null,
      failed: false,
      resourceType: 'xhr',
    },
  ];

  const idle = new Set([`GET ${ORIGIN}/api/idle-badge`]);
  const signatures = collectPollingSignatures(rawNetwork, idle, now);

  assert.equal(signatures.has(`GET ${ORIGIN}/api/logs?page=1`), false);
  assert.equal(signatures.has(`GET ${ORIGIN}/api/retry-once`), false);
  assert.equal(signatures.has(`GET ${ORIGIN}/api/old-endpoint`), false);
  assert.equal(signatures.has(`OPTIONS ${ORIGIN}/api/logs?page=1`), false);
  assert.equal(signatures.has(`GET ${ORIGIN}/api/status?scope=all`), true);
  assert.equal(signatures.has(`GET ${ORIGIN}/api/idle-badge`), true);
});

test('inspectedTargetMetadata exempts only a pinned icon div inside <form method="post">, while keeping native submitters and explicit formaction/formmethod protected', async () => {
  const makeResolved = ({
    tagName,
    attrs = {},
    formMethod = 'post',
    formAction = '/api/submit',
    nodeRole = 'button',
    nodeName = '搜索',
    nodeText = '',
  }) => {
    const fakeForm = formMethod
      ? {
          getAttribute: (name) =>
            name === 'method'
              ? formMethod
              : name === 'action'
                ? formAction
                : null,
        }
      : null;
    const fakeEl = {
      tagName,
      localName: tagName.toLowerCase(),
      closest: (selector) => (selector === 'form' ? fakeForm : null),
      getAttribute: (name) => attrs[name] ?? null,
    };
    return {
      node: {
        nodeId: `node_${tagName.toLowerCase()}`,
        role: nodeRole,
        name: nodeName,
        text: nodeText,
      },
      elementHandle: {
        getAttribute: async (name) => attrs[name] ?? null,
        evaluate: async (fn) => fn(fakeEl),
      },
    };
  };

  const page = { url: () => `${ORIGIN}/logs` };
  const policy = new PolicyInterceptor({
    mode: 'non_submitting',
    allowedOrigins: [ORIGIN],
  });

  // 1. <div class="suffix-box"> inside <form method="post">: NOT dangerous!
  const divSearchMeta = await inspectedTargetMetadata(
    makeResolved({ tagName: 'DIV', nodeName: '搜索' }),
    page,
    true,
  );
  assert.equal(divSearchMeta.isDangerousMutation, false);
  assert.equal(
    policy.checkAction(
      { name: 'click', args: { target: { nodeId: divSearchMeta.nodeId } } },
      divSearchMeta,
      page.url(),
    ).allowed,
    true,
  );

  // 1b. Any other button-like div may submit the form from script: protected.
  const divConfirmMeta = await inspectedTargetMetadata(
    makeResolved({ tagName: 'DIV', nodeName: '确定', nodeText: '确定' }),
    page,
  );
  assert.equal(divConfirmMeta.isDangerousMutation, true);
  // A pinned icon never lifts the guard from a native submitter.
  const pinnedButtonMeta = await inspectedTargetMetadata(
    makeResolved({ tagName: 'BUTTON', nodeName: '搜索' }),
    page,
    true,
  );
  assert.equal(pinnedButtonMeta.isDangerousMutation, true);

  // 2. <button type="submit"> inside <form method="post">: STILL dangerous!
  const buttonSubmitMeta = await inspectedTargetMetadata(
    makeResolved({
      tagName: 'BUTTON',
      attrs: { type: 'submit' },
      nodeName: '搜索',
    }),
    page,
  );
  assert.equal(buttonSubmitMeta.isDangerousMutation, true);
  assert.equal(
    policy.checkAction(
      { name: 'click', args: { target: { nodeId: buttonSubmitMeta.nodeId } } },
      buttonSubmitMeta,
      page.url(),
    ).allowed,
    false,
  );

  // 3. <button> (implicit submit) inside <form method="post">: STILL dangerous!
  const buttonDefaultMeta = await inspectedTargetMetadata(
    makeResolved({ tagName: 'BUTTON', nodeName: '查询' }),
    page,
  );
  assert.equal(buttonDefaultMeta.isDangerousMutation, true);

  // 4. <input type="submit"> inside <form method="post">: STILL dangerous!
  const inputSubmitMeta = await inspectedTargetMetadata(
    makeResolved({
      tagName: 'INPUT',
      attrs: { type: 'submit' },
      nodeRole: 'submit',
      nodeName: '提交',
    }),
    page,
  );
  assert.equal(inputSubmitMeta.isDangerousMutation, true);

  // 5. <div formaction="/api/save"> inside <form method="post">: STILL dangerous!
  const divFormActionMeta = await inspectedTargetMetadata(
    makeResolved({
      tagName: 'DIV',
      attrs: { formaction: '/api/save' },
      nodeName: '操作',
    }),
    page,
  );
  assert.equal(divFormActionMeta.isDangerousMutation, true);

  // 6. <div formmethod="post"> even inside GET form: STILL dangerous!
  const divFormMethodMeta = await inspectedTargetMetadata(
    makeResolved({
      tagName: 'DIV',
      attrs: { formmethod: 'post' },
      formMethod: 'get',
      nodeName: '操作',
    }),
    page,
  );
  assert.equal(divFormMethodMeta.isDangerousMutation, true);

  // 7. <div class="suffix-box"> with destructive name '删除': STILL blocked by destructive text!
  const divDeleteMeta = await inspectedTargetMetadata(
    makeResolved({ tagName: 'DIV', nodeName: '删除' }),
    page,
    true,
  );
  assert.equal(divDeleteMeta.isDangerousMutation, false);
  assert.equal(
    policy.checkAction(
      { name: 'click', args: { target: { nodeId: divDeleteMeta.nodeId } } },
      divDeleteMeta,
      page.url(),
    ).allowed,
    false,
  );
});

test('WaitAndRecoveryManager.beginDomSettle exposes optional structuralMutations count', async () => {
  const waiter = new WaitAndRecoveryManager();
  for (const expectedStructural of [0, 3]) {
    const page = {
      evaluateHandle: async () => ({
        evaluate: async (fn) =>
          fn({
            state: () => ({
              structural: expectedStructural,
              lastAt: 0,
              now: 500,
            }),
            stop() {},
          }),
        dispose: async () => {},
      }),
    };
    const domSettle = await waiter.beginDomSettle(page, {
      quietMs: 0,
      maxMs: 50,
    });
    const settled = await domSettle.settle();
    await domSettle.stop();
    assert.equal(settled.stable, true);
    assert.deepEqual(settled, { stable: true, waitedMs: settled.waitedMs });
    assert.equal(settled.structuralMutations, expectedStructural);
  }
});

test('press(Enter) with no business request (only background polling/heartbeat) and no DOM change emits PressNoEffectHint pointing to search button, excludes clear icon, and performs 0 auto-clicks', async () => {
  const now = Date.now();
  const recentAt = (offsetMs) => new Date(now - offsetMs).toISOString();

  const nodes = [
    {
      nodeId: 'search_input',
      frameId: 'main',
      role: 'text',
      inputType: 'text',
      name: '操作人',
      text: '',
      value: '张三',
      focused: true,
      visible: true,
      enabled: true,
      bounds: { left: 10, top: 10, width: 200, height: 32 },
    },
    // Clear icon appears BEFORE search icon with the same relatedNodeId — must be strictly excluded!
    {
      nodeId: 'btn_clear',
      frameId: 'main',
      role: 'button',
      name: '清除',
      text: '',
      relatedNodeId: 'search_input',
      visible: true,
      enabled: true,
      bounds: { left: 170, top: 14, width: 20, height: 20 },
    },
    {
      nodeId: 'btn_search',
      frameId: 'main',
      role: 'button',
      name: '搜索',
      text: '',
      relatedNodeId: 'search_input',
      visible: true,
      enabled: true,
      bounds: { left: 194, top: 14, width: 24, height: 24 },
    },
  ];

  const harness = createPressHarness({
    nodes,
    elementValue: '张三',
    structuralMutations: 0,
    idlePollingSignatures: new Set([`GET ${ORIGIN}/api/idle-refresh`]),
    preNetworkEntries: [
      {
        at: recentAt(20_000),
        method: 'GET',
        url: `${ORIGIN}/api/bg-status?_t=1`,
        status: null,
        failed: false,
        durationMs: null,
        resourceType: 'xhr',
      },
      {
        at: recentAt(10_000),
        method: 'GET',
        url: `${ORIGIN}/api/bg-status?_t=2`,
        status: null,
        failed: false,
        durationMs: null,
        resourceType: 'xhr',
      },
    ],
    onPress(_key, page) {
      // Only background noise/polling requests fire during press(Enter).
      makeRequest(page, { url: `${ORIGIN}/api/heartbeat?_t=9` });
      makeRequest(page, { url: `${ORIGIN}/api/bg-status?_t=3` });
      makeRequest(page, { url: `${ORIGIN}/api/idle-refresh?nonce=7` });
      makeRequest(page, {
        method: 'OPTIONS',
        url: `${ORIGIN}/api/search`,
      });
      makeRequest(page, {
        resourceType: 'image',
        url: `${ORIGIN}/static/icon.png`,
      });
    },
  });

  await harness.primeSnapshot();
  const listenersBefore = harness.page.listenerCount('request');

  const { result } = await harness.executor.execute(
    {
      name: 'press',
      args: {
        target: harness.targetFor('search_input'),
        key: 'Enter',
      },
    },
    harness.ctx,
  );

  assert.equal(result.status, 'succeeded');
  assert.equal(harness.getPressCount(), 1);
  assert.equal(
    harness.getClickCount(),
    0,
    'must never auto-click search button',
  );
  assert.equal(
    harness.page.listenerCount('request'),
    listenersBefore,
    'request listener must be detached in finally',
  );

  const hint = getPressNoEffectHint(result);
  assert.deepEqual(hint, {
    key: 'Enter',
    inputNodeId: 'search_input',
    searchButtonNodeId: 'btn_search',
    searchButtonName: '搜索',
    message:
      'Enter 没有触发请求或页面变化，可改点搜索按钮（nodeId=btn_search，name=搜索）。',
  });
});

test('press(Enter) with no related search button (only clear icon) emits generic hint without pointing to clear icon', async () => {
  const nodes = [
    {
      nodeId: 'search_input',
      frameId: 'main',
      role: 'search',
      inputType: 'search',
      name: '关键字',
      text: '',
      value: 'hello',
      focused: true,
      visible: true,
      enabled: true,
      bounds: { left: 10, top: 10, width: 200, height: 32 },
    },
    {
      nodeId: 'btn_clear',
      frameId: 'main',
      role: 'button',
      name: '清除搜索',
      text: '',
      relatedNodeId: 'search_input',
      visible: true,
      enabled: true,
      bounds: { left: 190, top: 14, width: 20, height: 20 },
    },
  ];

  const harness = createPressHarness({ nodes, elementValue: 'hello' });
  await harness.primeSnapshot();

  const { result } = await harness.executor.execute(
    {
      name: 'press',
      args: {
        target: harness.targetFor('search_input'),
        key: 'Enter',
      },
    },
    harness.ctx,
  );

  assert.equal(result.status, 'succeeded');
  const hint = getPressNoEffectHint(result);
  assert.deepEqual(hint, {
    key: 'Enter',
    inputNodeId: 'search_input',
    message: 'Enter 没有触发请求或页面变化，可改点页面上的搜索/查询按钮。',
  });
});

test('press(Enter) falls back to input.enterButtonNodeId when semantically search and visible/enabled', async () => {
  const nodes = [
    {
      nodeId: 'search_input',
      frameId: 'main',
      role: 'textbox',
      name: '关键词',
      text: '',
      value: 'demo',
      enterButtonNodeId: 'btn_query',
      visible: true,
      enabled: true,
      bounds: { left: 10, top: 10, width: 200, height: 32 },
    },
    {
      nodeId: 'btn_query',
      frameId: 'main',
      role: 'button',
      name: '查询',
      text: '查询',
      visible: true,
      enabled: true,
      bounds: { left: 220, top: 10, width: 60, height: 32 },
    },
  ];

  const harness = createPressHarness({ nodes, elementValue: 'demo' });
  await harness.primeSnapshot();

  const { result } = await harness.executor.execute(
    {
      name: 'press',
      args: {
        target: harness.targetFor('search_input'),
        key: 'Enter',
      },
    },
    harness.ctx,
  );

  assert.equal(result.status, 'succeeded');
  const hint = getPressNoEffectHint(result);
  assert.deepEqual(hint, {
    key: 'Enter',
    inputNodeId: 'search_input',
    searchButtonNodeId: 'btn_query',
    searchButtonName: '查询',
    message:
      'Enter 没有触发请求或页面变化，可改点搜索按钮（nodeId=btn_query，name=查询）。',
  });
});

test('request carrying input value (including URL-encoded Chinese or POST body) is always treated as a business request and never emits PressNoEffectHint', async () => {
  const inputVal = '张三';
  const encodedVal = encodeURIComponent(inputVal);

  // Case 1: URL-encoded Chinese in query string on a URL that matches noise/polling patterns!
  for (const variant of [
    {
      label: 'encoded Chinese query on heartbeat-like path',
      method: 'GET',
      url: `${ORIGIN}/api/metrics?operator=${encodedVal}&_t=99`,
      postData: null,
    },
    {
      label: 'raw Chinese in JSON POST body on previously idle-polled endpoint',
      method: 'POST',
      url: `${ORIGIN}/api/idle-polled-list`,
      postData: JSON.stringify({ operator: inputVal }),
    },
  ]) {
    const nodes = [
      {
        nodeId: 'search_input',
        frameId: 'main',
        role: 'text',
        inputType: 'text',
        name: '操作人',
        text: '',
        value: inputVal,
        visible: true,
        enabled: true,
        bounds: { left: 10, top: 10, width: 200, height: 32 },
      },
      {
        nodeId: 'btn_search',
        frameId: 'main',
        role: 'button',
        name: '搜索',
        text: '',
        relatedNodeId: 'search_input',
        visible: true,
        enabled: true,
        bounds: { left: 220, top: 10, width: 24, height: 24 },
      },
    ];

    const harness = createPressHarness({
      nodes,
      elementValue: inputVal,
      idlePollingSignatures: new Set([`POST ${ORIGIN}/api/idle-polled-list`]),
      onPress(_key, page) {
        makeRequest(page, {
          method: variant.method,
          url: variant.url,
          postData: variant.postData,
        });
      },
    });
    await harness.primeSnapshot();

    const { result } = await harness.executor.execute(
      {
        name: 'press',
        args: {
          target: harness.targetFor('search_input'),
          key: 'Enter',
        },
      },
      harness.ctx,
    );

    assert.equal(
      result.status,
      'succeeded',
      `expected succeeded for: ${variant.label}`,
    );
    assert.equal(
      getPressNoEffectHint(result),
      undefined,
      `should not emit hint for: ${variant.label}`,
    );
  }
});

test('press(Enter) triggering a real business request (including async in-flight request or single-prior-call endpoint) or DOM change emits no hint', async () => {
  const baseNodes = [
    {
      nodeId: 'search_input',
      frameId: 'main',
      role: 'text',
      inputType: 'text',
      name: '操作人',
      text: '',
      value: 'alice',
      visible: true,
      enabled: true,
      bounds: { left: 10, top: 10, width: 200, height: 32 },
    },
    {
      nodeId: 'btn_search',
      frameId: 'main',
      role: 'button',
      name: '搜索',
      text: '',
      relatedNodeId: 'search_input',
      visible: true,
      enabled: true,
      bounds: { left: 220, top: 10, width: 24, height: 24 },
    },
  ];

  // 1. Async in-flight business request settles after 50ms -> awaited before postSnapshot and no hint!
  let asyncRendered = false;
  const asyncHarness = createPressHarness({
    nodes: baseNodes,
    postNodes: () =>
      asyncRendered
        ? [
            ...baseNodes,
            {
              nodeId: 'row_1',
              frameId: 'main',
              role: 'statictext',
              name: '结果：alice',
              text: '结果：alice',
              visible: true,
              enabled: true,
              bounds: { left: 10, top: 60, width: 200, height: 24 },
            },
          ]
        : baseNodes,
    elementValue: 'alice',
    onPress(_key, page) {
      const pending = makeRequest(page, {
        url: `${ORIGIN}/api/audit-logs?page=1`,
        finishImmediately: false,
      });
      setTimeout(() => {
        asyncRendered = true;
        pending.finish();
      }, 40);
    },
  });
  await asyncHarness.primeSnapshot();
  const asyncRes = await asyncHarness.executor.execute(
    {
      name: 'press',
      args: {
        target: asyncHarness.targetFor('search_input'),
        key: 'Enter',
      },
    },
    asyncHarness.ctx,
  );
  assert.equal(asyncRes.result.status, 'succeeded');
  assert.equal(getPressNoEffectHint(asyncRes.result), undefined);
  assert.equal(
    asyncRes.snapshot.nodes.some((n) => n.nodeId === 'row_1'),
    true,
    'bounded wait should allow in-flight business request response to render before postSnapshot',
  );

  // 2. Endpoint seen only ONCE before ([REQ] + [200]) must NOT be treated as polling!
  const now = Date.now();
  const singlePriorHarness = createPressHarness({
    nodes: baseNodes,
    elementValue: 'alice',
    preNetworkEntries: [
      {
        at: new Date(now - 5_000).toISOString(),
        method: 'GET',
        url: `${ORIGIN}/api/audit-logs?page=1`,
        status: null,
        failed: false,
        durationMs: null,
        resourceType: 'xhr',
      },
      {
        at: new Date(now - 4_900).toISOString(),
        method: 'GET',
        url: `${ORIGIN}/api/audit-logs?page=1`,
        status: 200,
        failed: false,
        durationMs: 100,
        resourceType: 'xhr',
      },
    ],
    onPress(_key, page) {
      makeRequest(page, { url: `${ORIGIN}/api/audit-logs?page=1` });
    },
  });
  await singlePriorHarness.primeSnapshot();
  const singlePriorRes = await singlePriorHarness.executor.execute(
    {
      name: 'press',
      args: {
        target: singlePriorHarness.targetFor('search_input'),
        key: 'Enter',
      },
    },
    singlePriorHarness.ctx,
  );
  assert.equal(singlePriorRes.result.status, 'succeeded');
  assert.equal(getPressNoEffectHint(singlePriorRes.result), undefined);

  // 3. Structural DOM mutation (without network request) -> no hint!
  const domMutHarness = createPressHarness({
    nodes: baseNodes,
    elementValue: 'alice',
    structuralMutations: 2,
  });
  await domMutHarness.primeSnapshot();
  const domMutRes = await domMutHarness.executor.execute(
    {
      name: 'press',
      args: {
        target: domMutHarness.targetFor('search_input'),
        key: 'Enter',
      },
    },
    domMutHarness.ctx,
  );
  assert.equal(domMutRes.result.status, 'succeeded');
  assert.equal(getPressNoEffectHint(domMutRes.result), undefined);

  // 4. Snapshot fingerprint change (e.g. client-side filtering) -> no hint!
  const fpHarness = createPressHarness({
    nodes: baseNodes,
    postNodes: [
      ...baseNodes,
      {
        nodeId: 'client_row',
        frameId: 'main',
        role: 'statictext',
        name: '客户端过滤完成',
        text: '客户端过滤完成',
        visible: true,
        enabled: true,
        bounds: { left: 10, top: 60, width: 200, height: 24 },
      },
    ],
    elementValue: 'alice',
  });
  await fpHarness.primeSnapshot();
  const fpRes = await fpHarness.executor.execute(
    {
      name: 'press',
      args: {
        target: fpHarness.targetFor('search_input'),
        key: 'Enter',
      },
    },
    fpHarness.ctx,
  );
  assert.equal(fpRes.result.status, 'succeeded');
  assert.equal(getPressNoEffectHint(fpRes.result), undefined);

  // 5. Textarea and Button targets never emit PressNoEffectHint!
  const textareaHarness = createPressHarness({
    nodes: [
      {
        nodeId: 'memo',
        frameId: 'main',
        role: 'textbox',
        name: '备注',
        text: '',
        value: 'line1',
        visible: true,
        enabled: true,
        bounds: { left: 10, top: 10, width: 200, height: 80 },
      },
    ],
    elementTag: 'textarea',
    elementValue: 'line1',
  });
  await textareaHarness.primeSnapshot();
  const textareaRes = await textareaHarness.executor.execute(
    {
      name: 'press',
      args: {
        target: textareaHarness.targetFor('memo'),
        key: 'Enter',
      },
    },
    textareaHarness.ctx,
  );
  assert.equal(textareaRes.result.status, 'succeeded');
  assert.equal(getPressNoEffectHint(textareaRes.result), undefined);

  // 6. Native dialog triggered by press(Enter) -> no hint!
  const dialogHarness = createPressHarness({
    nodes: baseNodes,
    elementValue: 'alice',
    dialogsAfter: [
      {
        type: 'alert',
        message: '请输入有效条件',
        outcome: 'accepted',
        reason: '提示框只有「确定」',
      },
    ],
  });
  await dialogHarness.primeSnapshot();
  const dialogRes = await dialogHarness.executor.execute(
    {
      name: 'press',
      args: {
        target: dialogHarness.targetFor('search_input'),
        key: 'Enter',
      },
    },
    dialogHarness.ctx,
  );
  assert.equal(dialogRes.result.status, 'succeeded');
  assert.equal(getPressNoEffectHint(dialogRes.result), undefined);

  // 7. Non-Enter key (Tab) on single-line input never emits PressNoEffectHint!
  const tabHarness = createPressHarness({
    nodes: baseNodes,
    elementValue: 'alice',
  });
  await tabHarness.primeSnapshot();
  const tabRes = await tabHarness.executor.execute(
    {
      name: 'press',
      args: {
        target: tabHarness.targetFor('search_input'),
        key: 'Tab',
      },
    },
    tabHarness.ctx,
  );
  assert.equal(tabRes.result.status, 'succeeded');
  assert.equal(getPressNoEffectHint(tabRes.result), undefined);

  // 8. Button target pressing Enter never emits PressNoEffectHint!
  const buttonHarness = createPressHarness({
    nodes: [
      {
        nodeId: 'btn_only',
        frameId: 'main',
        role: 'button',
        name: '普通按钮',
        text: '普通按钮',
        visible: true,
        enabled: true,
        bounds: { left: 10, top: 10, width: 80, height: 32 },
      },
    ],
    elementTag: 'button',
    elementValue: '',
  });
  await buttonHarness.primeSnapshot();
  const buttonRes = await buttonHarness.executor.execute(
    {
      name: 'press',
      args: {
        target: buttonHarness.targetFor('btn_only'),
        key: 'Enter',
      },
    },
    buttonHarness.ctx,
  );
  assert.equal(buttonRes.result.status, 'succeeded');
  assert.equal(getPressNoEffectHint(buttonRes.result), undefined);
});

test('BrowserSessionImpl records bounded idle polling signatures, clears them on private auth/close, and preserves PressNoEffectHint across redaction', async () => {
  const secretToken = 'secret-auth-token-p39a-9999';
  const context = new EventEmitter();
  const page = Object.assign(new EventEmitter(), {
    url: () => `${ORIGIN}/logs`,
    isClosed: () => false,
    frames: () => [],
    context: () => context,
  });
  context.pages = () => [page];
  context.isClosed = () => false;
  context.close = async () => {
    context.emit('close');
  };

  const session = new BrowserSessionImpl(
    randomUUID(),
    {
      ...makeIds(),
      mode: 'full',
      allowedOrigins: [ORIGIN],
    },
    context,
    page,
    randomUUID(),
  );
  session.rememberAuthenticationValue(secretToken);

  try {
    // Emit idle XHR/fetch requests while no tool is executing.
    page.emit('request', {
      url: () => `${ORIGIN}/api/poll-one?token=${secretToken}&_t=100`,
      method: () => 'GET',
      resourceType: () => 'xhr',
    });
    page.emit('request', {
      url: () => `${ORIGIN}/api/ignored-image.png`,
      method: () => 'GET',
      resourceType: () => 'image',
    });
    page.emit('request', {
      url: () => `${ORIGIN}/api/preflight`,
      method: () => 'OPTIONS',
      resourceType: () => 'xhr',
    });

    assert.equal(session.idlePollingSignatures.size, 1);
    const [recordedSig] = [...session.idlePollingSignatures];
    assert.ok(recordedSig.startsWith(`GET ${ORIGIN}/api/poll-one`));
    assert.equal(
      recordedSig.includes(secretToken),
      false,
      'idle polling signatures must never retain raw auth secrets',
    );

    // Bounded cap at 200 entries.
    for (let i = 0; i < 220; i += 1) {
      page.emit('request', {
        url: () => `${ORIGIN}/api/poll-bulk-${i}?_t=${i}`,
        method: () => 'GET',
        resourceType: () => 'fetch',
      });
    }
    assert.equal(session.idlePollingSignatures.size, 200);

    // Private authentication clears existing signatures and ignores requests without reading URL.
    session.beginPrivateAuthentication();
    assert.equal(session.idlePollingSignatures.size, 0);
    let urlReads = 0;
    page.emit('request', {
      url: () => {
        urlReads += 1;
        return `${ORIGIN}/api/private-login`;
      },
      method: () => 'POST',
      resourceType: () => 'xhr',
    });
    assert.equal(urlReads, 0);
    assert.equal(session.idlePollingSignatures.size, 0);
    session.endPrivateAuthentication();

    // Emit one idle polling signature for executeTool verification.
    page.emit('request', {
      url: () => `${ORIGIN}/api/unread-idle?_t=1`,
      method: () => 'GET',
      resourceType: () => 'xhr',
    });
    assert.equal(
      session.idlePollingSignatures.has(`GET ${ORIGIN}/api/unread-idle`),
      true,
    );

    // Stub executor.execute to verify getIdlePollingSignatures is passed AND PressNoEffectHint survives redaction.
    const fakeSnapshot = {
      snapshotId: randomUUID(),
      pageId: session.activePageId,
      frameIds: ['main'],
      displayUrl: `${ORIGIN}/logs`,
      title: `日志 ${secretToken}`,
      responseStatus: 200,
      capturedAt: new Date().toISOString(),
      stateVersion: 2,
      viewport: { width: 1280, height: 720 },
      nodes: [],
      screenshotRef: null,
      networkSummary: [],
      consoleSummary: [],
      truncated: false,
      redacted: true,
    };
    let seenIdleSet = null;
    session.executor.execute = async (_toolCall, execCtx) => {
      seenIdleSet = execCtx.getIdlePollingSignatures?.();
      // Requests emitted while toolExecutionInProgress is true must NOT enter idlePollingSignatures.
      page.emit('request', {
        url: () => `${ORIGIN}/api/during-tool`,
        method: () => 'GET',
        resourceType: () => 'xhr',
      });
      const rawResult = markPressNoEffectHint(
        {
          requestId: randomUUID(),
          actionId: randomUUID(),
          status: 'succeeded',
          data: fakeSnapshot,
          reasonCode: null,
          evidenceRefs: [],
        },
        {
          key: 'Enter',
          inputNodeId: 'input_1',
          searchButtonNodeId: 'btn_search',
          searchButtonName: '搜索',
          message:
            'Enter 没有触发请求或页面变化，可改点搜索按钮（nodeId=btn_search，name=搜索）。',
        },
      );
      return { result: rawResult, snapshot: fakeSnapshot };
    };

    const finalResult = await session.executeTool({
      name: 'press',
      args: { key: 'Enter' },
    });

    assert.ok(seenIdleSet?.has(`GET ${ORIGIN}/api/unread-idle`));
    assert.equal(
      session.idlePollingSignatures.has(`GET ${ORIGIN}/api/during-tool`),
      false,
      'requests during toolExecutionInProgress must not be recorded as idle polling',
    );
    // Redaction ran on result.data while PressNoEffectHint survived intact.
    assert.equal(finalResult.data.title.includes(secretToken), false);
    assert.deepEqual(getPressNoEffectHint(finalResult), {
      key: 'Enter',
      inputNodeId: 'input_1',
      searchButtonNodeId: 'btn_search',
      searchButtonName: '搜索',
      message:
        'Enter 没有触发请求或页面变化，可改点搜索按钮（nodeId=btn_search，name=搜索）。',
    });
  } finally {
    await session.close();
  }

  assert.equal(
    session.idlePollingSignatures.size,
    0,
    'releaseTaskData must clear idlePollingSignatures on close',
  );
});
