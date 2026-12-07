import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { isUnauthenticatedApiError } from '../src/components/session/workbenchState.ts';
import * as runWaitingModule from '../src/components/sessions/runWaiting.ts';

const require = createRequire(new URL('../package.json', import.meta.url));
const { transformSync } = createRequire(require.resolve('vite'))('esbuild');

const reactFor = (hooks) => ({
  Fragment: 'Fragment',
  createContext: (defaultValue) => ({
    Provider: 'ContextProvider',
    _currentValue: defaultValue,
  }),
  createElement: (type, props, ...children) => ({
    type,
    props: {
      ...props,
      ...(children.length > 0
        ? { children: children.length === 1 ? children[0] : children }
        : {}),
    },
  }),
  ...hooks,
});

function createHookHarness(component, React, props = {}, setHooks = () => {}) {
  const slots = [];
  let cursor = 0;
  let pendingEffects = [];
  let tree;

  const depsChanged = (previous, next) =>
    !previous ||
    !next ||
    previous.length !== next.length ||
    previous.some((value, index) => !Object.is(value, next[index]));

  const useState = (initial) => {
    const index = cursor++;
    if (!slots[index]) {
      slots[index] = {
        kind: 'state',
        value: typeof initial === 'function' ? initial() : initial,
      };
    }
    const slot = slots[index];
    return [
      slot.value,
      (next) => {
        slot.value = typeof next === 'function' ? next(slot.value) : next;
      },
    ];
  };

  const useRef = (initial) => {
    const index = cursor++;
    if (!slots[index]) {
      slots[index] = { kind: 'ref', value: { current: initial } };
    }
    return slots[index].value;
  };

  const useMemo = (factory, deps) => {
    const index = cursor++;
    const slot = slots[index];
    if (!slot || depsChanged(slot.deps, deps)) {
      slots[index] = { kind: 'memo', deps, value: factory() };
    }
    return slots[index].value;
  };

  const useCallback = (callback, deps) => useMemo(() => callback, deps);

  const useEffect = (effect, deps) => {
    const index = cursor++;
    const slot = slots[index];
    if (!slot || depsChanged(slot.deps, deps)) {
      pendingEffects.push({ index, effect, deps });
    }
  };

  const useContext = (ctx) => ctx._currentValue;

  React.useState = useState;
  React.useRef = useRef;
  React.useMemo = useMemo;
  React.useCallback = useCallback;
  React.useEffect = useEffect;
  React.useLayoutEffect = useEffect;
  React.useContext = useContext;

  setHooks({
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
    useLayoutEffect: useEffect,
    useContext,
  });

  const render = (nextProps = props) => {
    props = nextProps;
    cursor = 0;
    pendingEffects = [];
    tree = component(props);
    for (const pending of pendingEffects) {
      const previous = slots[pending.index];
      previous?.cleanup?.();
      const cleanup = pending.effect();
      slots[pending.index] = {
        kind: 'effect',
        deps: pending.deps,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
      };
    }
    return tree;
  };

  const unmount = () => {
    for (const slot of slots) {
      if (slot?.kind === 'effect') {
        slot.cleanup?.();
        slot.cleanup = undefined;
      }
    }
  };

  const nodes = () => {
    const result = [];
    const visit = (node) => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object' || !('type' in node)) return;
      result.push(node);
      visit(node.props?.children);
    };
    visit(tree);
    return result;
  };

  return { render, unmount, nodes, getTree: () => tree };
}

function loadModuleComponent(path, exportName, imports, props, vmGlobals) {
  const hookMethods = {};
  const delegatedHooks = Object.fromEntries(
    [
      'useState',
      'useRef',
      'useMemo',
      'useCallback',
      'useEffect',
      'useLayoutEffect',
      'useContext',
    ].map((name) => [name, (...args) => hookMethods[name](...args)]),
  );
  const React = reactFor(delegatedHooks);
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const compiled = transformSync(source, {
    loader: 'tsx',
    format: 'cjs',
  }).code;
  const module = { exports: {} };
  const globalNames = Object.keys(vmGlobals);
  new Function('require', 'module', 'exports', ...globalNames, compiled)(
    (specifier) => {
      if (specifier === 'react') return React;
      if (!(specifier in imports)) {
        throw new Error(`Unexpected offline import: ${specifier}`);
      }
      return imports[specifier];
    },
    module,
    module.exports,
    ...globalNames.map((name) => vmGlobals[name]),
  );
  const harness = createHookHarness(
    module.exports[exportName],
    React,
    props,
    (methods) => Object.assign(hookMethods, methods),
  );
  return { ...harness, exports: module.exports };
}

function createDomEnv(
  initialTitle = 'LocalQA - 自动化网页质量分析工作台',
  { enableDesktopNotification = false } = {},
) {
  const windowListeners = new Map();
  const docListeners = new Map();
  const storage = new Map();
  const desktopNotifications = [];
  let intervalCallback = null;

  class MockNotification {
    static permission = 'granted';
    static async requestPermission() {
      return MockNotification.permission;
    }
    constructor(title, options = {}) {
      this.title = title;
      this.options = options;
      this.closed = false;
      this.onclose = null;
      this.onclick = null;
      desktopNotifications.push(this);
    }
    close() {
      this.closed = true;
      this.onclose?.();
    }
  }

  const addListener = (map, type, fn) => {
    let set = map.get(type);
    if (!set) {
      set = new Set();
      map.set(type, set);
    }
    set.add(fn);
  };

  const removeListener = (map, type, fn) => {
    map.get(type)?.delete(fn);
  };

  const dispatch = (map, event) => {
    const handlers = Array.from(map.get(event.type) ?? []);
    for (const fn of handlers) {
      fn(event);
    }
  };

  const document = {
    title: initialTitle,
    hidden: false,
    addEventListener(type, fn) {
      addListener(docListeners, type, fn);
    },
    removeEventListener(type, fn) {
      removeListener(docListeners, type, fn);
    },
    dispatchEvent(event) {
      dispatch(docListeners, event);
      return true;
    },
  };

  const window = {
    isSecureContext: enableDesktopNotification,
    ...(enableDesktopNotification ? { Notification: MockNotification } : {}),
    CustomEvent: globalThis.CustomEvent,
    sessionStorage: {
      getItem(key) {
        return storage.has(key) ? storage.get(key) : null;
      },
      setItem(key, val) {
        storage.set(key, String(val));
      },
    },
    addEventListener(type, fn) {
      addListener(windowListeners, type, fn);
    },
    removeEventListener(type, fn) {
      removeListener(windowListeners, type, fn);
    },
    dispatchEvent(event) {
      dispatch(windowListeners, event);
      return true;
    },
    setInterval(cb) {
      intervalCallback = cb;
      return 1;
    },
    clearInterval() {
      intervalCallback = null;
    },
    setTimeout,
    clearTimeout,
  };

  return {
    window,
    document,
    CustomEvent: globalThis.CustomEvent,
    ...(enableDesktopNotification ? { Notification: MockNotification } : {}),
    desktopNotifications,
    getIntervalCallback: () => intervalCallback,
  };
}

function setupWatcherAndRunStore({
  runsState,
  inputsByRunState,
  respondToInputImpl,
  initialProjectId = 'proj-lqa09',
  enableDesktopNotification = false,
}) {
  const env = createDomEnv('LocalQA - 自动化网页质量分析工作台', {
    enableDesktopNotification,
  });
  const routes = [];
  let sseOpts = null;
  let currentProject = initialProjectId ? { id: initialProjectId } : null;

  const api = {
    listRuns: async ({ projectId } = {}) => ({
      items: runsState
        .filter((r) => !projectId || !r.projectId || r.projectId === projectId)
        .map((r) => ({ ...r })),
    }),
    listRunInputs: async (runId) => ({
      items: (inputsByRunState.get(runId) ?? []).map((item) => ({ ...item })),
    }),
    getRun: async (runId) =>
      runsState.find((r) => r.id === runId) ?? runsState[0] ?? null,
    listRunCases: async () => ({ items: [], nextCursor: null }),
    listRunTasks: async () => ({ items: [], nextCursor: null }),
    listRunFindings: async () => ({ items: [], nextCursor: null }),
    getReport: async () => null,
    listEventHistory: async () => ({ items: [] }),
    respondToInput:
      respondToInputImpl ??
      (async (runId, inputId, payload) => {
        const list = inputsByRunState.get(runId) ?? [];
        const target = list.find((i) => i.id === inputId);
        const nextStatus =
          payload.decision === 'reject' ? 'rejected' : 'resolved';
        const updated = {
          ...(target ?? {
            id: inputId,
            runId,
            kind: 'clarification',
            prompt: '',
            expiresAt: '2099-01-01T00:00:00.000Z',
          }),
          status: nextStatus,
          version: payload.expectedVersion + 1,
        };
        // Real backend GET /runs/:runId/inputs only returns pending items
        inputsByRunState.set(
          runId,
          list.filter((i) => i.id !== inputId),
        );
        const run = runsState.find((r) => r.id === runId);
        if (run && run.status === 'awaiting_input') {
          run.status = 'running';
        }
        return updated;
      }),
  };

  const getSessionGeneration = () => 1;
  const expireSession = () => {
    assert.fail('authenticated fixture should not expire');
  };
  const watcherImports = {
    '../../api/index.ts': { defaultApiClient: api },
    '../../state/AppContext.tsx': {
      useApp: () => ({
        currentProject,
        currentUser: { id: 'user-lqa09' },
        setRoute: (route, params) => routes.push({ route, params }),
        getSessionGeneration,
        expireSession,
      }),
    },
    '../ui/AppIcon.tsx': { AppIcon: 'AppIcon' },
    '../sessions/sessionMeta.ts': {
      sessionTitle: (run) => run.title ?? run.id,
    },
    '../session/workbenchState.ts': { isUnauthenticatedApiError },
  };

  const watcher = loadModuleComponent(
    '../src/components/layout/SessionNotificationWatcher.tsx',
    'SessionNotificationWatcher',
    watcherImports,
    {},
    env,
  );

  class FakeSseClient {
    constructor(opts) {
      this.opts = opts;
      sseOpts = opts;
    }
    connect() {}
    disconnect() {}
    retry() {}
  }

  const runStoreImports = {
    '../api/index.ts': {
      defaultApiClient: api,
      SseClient: FakeSseClient,
      fetchRunMessages: async () => [],
      recordMessageRendered: () => {},
    },
    '../api/pagination.ts': {
      readAllPages: async () => [],
    },
    '../components/sessions/runWaiting.ts': runWaitingModule,
    './runEventHistory.ts': {
      mergeRunEventHistory: (_runId, prev, next) => [...prev, ...next],
    },
  };

  const mountRunStore = (runId) => {
    const store = loadModuleComponent(
      '../src/state/RunStore.tsx',
      'RunStoreProvider',
      runStoreImports,
      { runId, children: null },
      {
        ...env,
        setInterval: () => 99,
        clearInterval: () => {},
      },
    );
    const getStoreValue = () => store.getTree().props.value;
    return {
      ...store,
      getStoreValue,
      getSseOpts: () => sseOpts,
    };
  };

  const getToastTestIds = () =>
    watcher
      .nodes()
      .map((n) => n.props?.['data-testid'])
      .filter(
        (id) => typeof id === 'string' && id.startsWith('session-toast-'),
      );

  const pollWatcher = async () => {
    const cb = env.getIntervalCallback();
    assert.equal(typeof cb, 'function', 'watcher interval callback is wired');
    cb();
    await nextTurn();
    await nextTurn();
    watcher.render();
  };

  const setCurrentProject = (nextProject) => {
    currentProject = nextProject;
    watcher.render();
  };

  return {
    env,
    api,
    watcher,
    mountRunStore,
    getToastTestIds,
    pollWatcher,
    setCurrentProject,
    routes,
  };
}

test('LQA-09 (1): pending question creates toast card + (1) title badge, and answering on same page via RunStore immediately clears both without waiting 30s poll', async () => {
  const createdAt = new Date().toISOString();
  const runsState = [
    {
      id: 'run-q1',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: '柔性114冒烟会话',
    },
  ];
  const inputsByRunState = new Map([['run-q1', []]]);

  const h = setupWatcherAndRunStore({ runsState, inputsByRunState });

  // Baseline poll
  h.watcher.render();
  await nextTurn();
  await nextTurn();
  h.watcher.render();
  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');

  // Main AI asks a clarification question
  runsState[0].status = 'awaiting_input';
  const pendingInput = {
    id: 'input-q1',
    runId: 'run-q1',
    kind: 'clarification',
    status: 'pending',
    prompt: '请确认测试账号是否允许访问供应链预警详情抽屉？',
    expiresAt: '2099-01-01T00:00:00.000Z',
    version: 1,
  };
  inputsByRunState.set('run-q1', [pendingInput]);

  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:input-q1',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  // User opens workbench and submits answer via RunStore.respondInput (NO poll triggered!)
  const store = h.mountRunStore('run-q1');
  store.render();
  await nextTurn();
  await nextTurn();
  store.render();
  assert.equal(store.getStoreValue().activeInputRequest?.id, 'input-q1');

  await store.getStoreValue().respondInput('provide', '确认允许只读查看');
  await nextTurn();
  h.watcher.render();

  // Toast card and (1) title badge are IMMEDIATELY cleared before next 30s poll!
  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');

  store.unmount();
  h.watcher.unmount();
});

test('LQA-09 (2): cross-tab / MCP answer or run cancellation clears question toast card and (1) badge on next poll, without mis-clearing when run resumes running while input stays pending', async () => {
  const createdAt = new Date().toISOString();
  const runsState = [
    {
      id: 'run-mcp-1',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: 'MCP跨端回答会话A',
    },
    {
      id: 'run-mcp-2',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: 'MCP跨端回答会话B',
    },
    {
      id: 'run-mcp-3',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: '取消中的提问会话C',
    },
  ];
  const inputsByRunState = new Map([
    ['run-mcp-1', []],
    ['run-mcp-2', []],
    ['run-mcp-3', []],
  ]);

  const h = setupWatcherAndRunStore({ runsState, inputsByRunState });

  // Baseline
  h.watcher.render();
  await nextTurn();
  await nextTurn();

  // Subcase A: Question appears on run-mcp-1 while awaiting_input
  runsState[0].status = 'awaiting_input';
  inputsByRunState.set('run-mcp-1', [
    {
      id: 'inp-mcp-1',
      runId: 'run-mcp-1',
      kind: 'clarification',
      status: 'pending',
      prompt: '外部回答问题1',
      expiresAt: '2099-01-01T00:00:00.000Z',
      version: 1,
    },
  ]);
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-mcp-1',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  // Parallel task starts so run-mcp-1 flips back to 'running' while inp-mcp-1 is STILL pending -> must NOT clear!
  runsState[0].status = 'running';
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-mcp-1',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  // Answered via MCP -> pending list is now empty -> clears on poll
  inputsByRunState.set('run-mcp-1', []);
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');

  // Subcase B: Question appears on run-mcp-2, then expires (listRunInputs returns status: 'expired')
  runsState[1].status = 'awaiting_input';
  inputsByRunState.set('run-mcp-2', [
    {
      id: 'inp-mcp-2',
      runId: 'run-mcp-2',
      kind: 'clarification',
      status: 'pending',
      prompt: '超时过期问题2',
      expiresAt: '2099-01-01T00:00:00.000Z',
      version: 1,
    },
  ]);
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-mcp-2',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  // Even before run status flips, input status becomes 'expired' -> clears on poll
  inputsByRunState.set('run-mcp-2', [
    {
      id: 'inp-mcp-2',
      runId: 'run-mcp-2',
      kind: 'clarification',
      status: 'expired',
      prompt: '超时过期问题2',
      expiresAt: '2099-01-01T00:00:00.000Z',
      version: 2,
    },
  ]);
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');

  // Subcase C: Question appears on run-mcp-3, then run enters 'cancelling' -> clears immediately on poll
  runsState[1].status = 'running';
  runsState[2].status = 'running';
  inputsByRunState.set('run-mcp-3', [
    {
      id: 'inp-mcp-3',
      runId: 'run-mcp-3',
      kind: 'clarification',
      status: 'pending',
      prompt: '即将取消会话的问题3',
      expiresAt: '2099-01-01T00:00:00.000Z',
      version: 1,
    },
  ]);
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-mcp-3',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  runsState[2].status = 'cancelling';
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');

  h.watcher.unmount();
});

test('LQA-09 (3): multiple notifications coexist — resolving one question removes only that card and preserves exact unread count for finished & still-pending question cards', async () => {
  const createdAt = new Date().toISOString();
  const runsState = [
    {
      id: 'run-fin',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: '即将完成的会话',
    },
    {
      id: 'run-q-a',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: '待提问会话A',
    },
    {
      id: 'run-q-b',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: '待提问会话B',
    },
  ];
  const inputsByRunState = new Map([
    ['run-fin', []],
    ['run-q-a', []],
    ['run-q-b', []],
  ]);

  const h = setupWatcherAndRunStore({ runsState, inputsByRunState });

  // Baseline
  h.watcher.render();
  await nextTurn();
  await nextTurn();

  // 1 finished run + 2 pending questions fire -> total 3 unread notifications
  runsState[0].status = 'completed';
  runsState[1].status = 'awaiting_input';
  runsState[2].status = 'awaiting_input';
  inputsByRunState.set('run-q-a', [
    {
      id: 'inp-a',
      runId: 'run-q-a',
      kind: 'clarification',
      status: 'pending',
      prompt: '提问A',
      expiresAt: '2099-01-01T00:00:00.000Z',
      version: 1,
    },
  ]);
  inputsByRunState.set('run-q-b', [
    {
      id: 'inp-b',
      runId: 'run-q-b',
      kind: 'clarification',
      status: 'pending',
      prompt: '提问B',
      expiresAt: '2099-01-01T00:00:00.000Z',
      version: 1,
    },
  ]);

  await h.pollWatcher();
  assert.equal(h.getToastTestIds().length, 3);
  assert.equal(h.env.document.title, '(3) LocalQA - 自动化网页质量分析工作台');

  // Answer inp-a on same page -> immediately drops inp-a, keeps finished + inp-b, badge becomes (2)
  const storeA = h.mountRunStore('run-q-a');
  storeA.render();
  await nextTurn();
  await nextTurn();
  storeA.render();
  await storeA.getStoreValue().respondInput('provide', '回答A');
  await nextTurn();
  h.watcher.render();

  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-b',
    'session-toast-run_done:run-fin:completed',
  ]);
  assert.equal(h.env.document.title, '(2) LocalQA - 自动化网页质量分析工作台');

  // Answer inp-b externally -> next poll drops inp-b, keeps finished card, badge becomes (1)
  runsState[2].status = 'running';
  inputsByRunState.set('run-q-b', []);
  await h.pollWatcher();

  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-run_done:run-fin:completed',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  // Dismiss the remaining finished card -> badge restores clean title
  const dismissBtn = h.watcher
    .nodes()
    .find(
      (n) =>
        n.props?.['data-testid'] ===
        'btn-dismiss-toast-run_done:run-fin:completed',
    );
  assert.ok(dismissBtn, 'finished toast dismiss button exists');
  dismissBtn.props.onClick();
  h.watcher.render();

  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');

  storeA.unmount();
  h.watcher.unmount();
});

test('LQA-09 (4): run finishing in same poll window replaces stale question toast with finished toast at (1) badge, and in-flight slow poll never re-adds already-answered question', async () => {
  const createdAt = new Date().toISOString();
  const runsState = [
    {
      id: 'run-fast',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: '快速结束会话',
    },
  ];
  const inputsByRunState = new Map([['run-fast', []]]);

  const h = setupWatcherAndRunStore({ runsState, inputsByRunState });
  h.watcher.render();
  await nextTurn();
  await nextTurn();

  // Question appears -> (1)
  runsState[0].status = 'awaiting_input';
  inputsByRunState.set('run-fast', [
    {
      id: 'inp-fast-1',
      runId: 'run-fast',
      kind: 'clarification',
      status: 'pending',
      prompt: '快速提问',
      expiresAt: '2099-01-01T00:00:00.000Z',
      version: 1,
    },
  ]);
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-fast-1',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  // Before next poll, question is answered AND run completes!
  runsState[0].status = 'completed';
  inputsByRunState.set('run-fast', []);
  await h.pollWatcher();

  // Old question card is gone, replaced by finished card, and unread badge is (1), NOT (2)!
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-run_done:run-fast:completed',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  // Also verify SSE input.resolved event on RunStore dispatches immediate clearance
  runsState.push({
    id: 'run-sse',
    creatorId: 'user-lqa09',
    createdAt: new Date(Date.now() + 1000).toISOString(),
    status: 'awaiting_input',
    title: 'SSE即时消除会话',
  });
  inputsByRunState.set('run-sse', [
    {
      id: 'inp-sse-1',
      runId: 'run-sse',
      kind: 'clarification',
      status: 'pending',
      prompt: 'SSE提问',
      expiresAt: '2099-01-01T00:00:00.000Z',
      version: 1,
    },
  ]);
  await h.pollWatcher();
  assert.equal(h.env.document.title, '(2) LocalQA - 自动化网页质量分析工作台');

  const sseStore = h.mountRunStore('run-sse');
  sseStore.render();
  await nextTurn();
  await nextTurn();
  sseStore.render();

  // Simulate SSE input.resolved arriving from server
  sseStore.getSseOpts().onEvent({
    id: 'evt-resolved-1',
    runId: 'run-sse',
    sequence: 10,
    timestamp: new Date().toISOString(),
    type: 'input.resolved',
    payload: {
      id: 'inp-sse-1',
      runId: 'run-sse',
      status: 'resolved',
      version: 2,
    },
  });
  h.watcher.render();

  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-run_done:run-fast:completed',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  // Verify in-flight slow poll race: if poll starts while inp-race-1 is pending,
  // and user resolves inp-race-1 before listRunInputs resolves, the stale poll does NOT pop up a ghost toast!
  let resolveSlowInputs;
  const origListRunInputs = h.api.listRunInputs;
  runsState.push({
    id: 'run-race',
    creatorId: 'user-lqa09',
    createdAt: new Date(Date.now() + 2000).toISOString(),
    status: 'awaiting_input',
    title: '慢轮询竞态会话',
  });
  h.api.listRunInputs = async (runId) => {
    if (runId === 'run-race') {
      return new Promise((resolve) => {
        resolveSlowInputs = () =>
          resolve({
            items: [
              {
                id: 'inp-race-1',
                runId: 'run-race',
                kind: 'clarification',
                status: 'pending',
                prompt: '竞态提问',
                expiresAt: '2099-01-01T00:00:00.000Z',
                version: 1,
              },
            ],
          });
      });
    }
    return origListRunInputs(runId);
  };

  // Start pollOnce (stays in-flight waiting on resolveSlowInputs)
  h.env.getIntervalCallback()();
  await nextTurn();

  // While poll is in-flight, user already answered inp-race-1 on the page!
  h.env.window.dispatchEvent(
    new h.env.CustomEvent('lqa:input-request-resolved', {
      detail: { runId: 'run-race', inputRequestId: 'inp-race-1' },
    }),
  );

  // Now the slow in-flight poll returns its stale snapshot containing pending inp-race-1
  resolveSlowInputs();
  await nextTurn();
  await nextTurn();
  h.watcher.render();

  assert.deepEqual(
    h.getToastTestIds(),
    ['session-toast-run_done:run-fast:completed'],
    'already-resolved input must never pop up a stale ghost toast',
  );
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  sseStore.unmount();
  h.watcher.unmount();
});

test('LQA-09 (5): parallel-task run in running status with pending input retains question toast and (1) badge across polls (including transient listRunInputs failure), then clears once input becomes non-pending while run stays running', async () => {
  const createdAt = new Date().toISOString();
  const runsState = [
    {
      id: 'run-parallel',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: '并行任务主AI提问会话',
    },
  ];
  const inputsByRunState = new Map([['run-parallel', []]]);

  const h = setupWatcherAndRunStore({ runsState, inputsByRunState });

  // Baseline poll while run is 'running' with no pending inputs
  h.watcher.render();
  await nextTurn();
  await nextTurn();
  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');

  // Main AI emits a pending clarification question while parallel tasks keep run.status === 'running'
  const parallelQuestion = {
    id: 'inp-parallel-1',
    runId: 'run-parallel',
    kind: 'clarification',
    status: 'pending',
    prompt: '并行探索进行中：请确认订单导出按钮是否允许点击？',
    expiresAt: '2099-01-01T00:00:00.000Z',
    version: 1,
  };
  inputsByRunState.set('run-parallel', [parallelQuestion]);

  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-parallel-1',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  // Subsequent polls: run.status remains 'running' and input remains 'pending' -> card & (1) badge MUST stay intact!
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-parallel-1',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  // Transient listRunInputs network failure while run is 'running' -> must NOT falsely clear pending card!
  const origListRunInputs = h.api.listRunInputs;
  h.api.listRunInputs = async () => {
    throw new Error('temporary network error');
  };
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-parallel-1',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');
  h.api.listRunInputs = origListRunInputs;

  // Even if the run ages past the 24h recent window while still 'running', existing question toast still polls listRunInputs
  runsState[0].createdAt = new Date(
    Date.now() - 25 * 60 * 60 * 1000,
  ).toISOString();
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-parallel-1',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  // User answers the question elsewhere -> listRunInputs returns status: 'resolved' while run.status is STILL 'running'
  inputsByRunState.set('run-parallel', [
    {
      ...parallelQuestion,
      status: 'resolved',
      version: 2,
    },
  ]);
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');

  h.watcher.unmount();
});

test('LQA-09 (6): switching currentProject clears old project question cards, closes their desktop Notifications, preserves finished cards, and accurately recomputes (N) title badge', async () => {
  const createdAt = new Date().toISOString();
  const runsState = [
    {
      id: 'run-alpha-fin',
      projectId: 'proj-alpha',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: '项目Alpha完成会话',
    },
    {
      id: 'run-alpha-q',
      projectId: 'proj-alpha',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: '项目Alpha提问会话',
    },
    {
      id: 'run-beta-q',
      projectId: 'proj-beta',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: '项目Beta提问会话',
    },
  ];
  const inputsByRunState = new Map([
    ['run-alpha-fin', []],
    ['run-alpha-q', []],
    ['run-beta-q', []],
  ]);

  const h = setupWatcherAndRunStore({
    runsState,
    inputsByRunState,
    initialProjectId: 'proj-alpha',
    enableDesktopNotification: true,
  });

  // Baseline proj-alpha
  h.watcher.render();
  await nextTurn();
  await nextTurn();
  assert.deepEqual(h.getToastTestIds(), []);

  // proj-alpha produces 1 finished toast + 1 pending question toast -> (2) badge & 2 desktop Notifications
  runsState[0].status = 'completed';
  inputsByRunState.set('run-alpha-q', [
    {
      id: 'inp-alpha-1',
      runId: 'run-alpha-q',
      kind: 'clarification',
      status: 'pending',
      prompt: 'Alpha待回答问题',
      expiresAt: '2099-01-01T00:00:00.000Z',
      version: 1,
    },
  ]);
  await h.pollWatcher();

  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-alpha-1',
    'session-toast-run_done:run-alpha-fin:completed',
  ]);
  assert.equal(h.env.document.title, '(2) LocalQA - 自动化网页质量分析工作台');
  assert.equal(h.env.desktopNotifications.length, 2);
  const alphaFinishedDesktop = h.env.desktopNotifications.find(
    (n) => n.options.tag === 'run_done:run-alpha-fin:completed',
  );
  const alphaQuestionDesktop = h.env.desktopNotifications.find(
    (n) => n.options.tag === 'input_pending:inp-alpha-1',
  );
  assert.equal(alphaFinishedDesktop?.closed, false);
  assert.equal(alphaQuestionDesktop?.closed, false);

  // Switch project to proj-beta -> immediately removes proj-alpha question card, closes its desktop Notification,
  // keeps proj-alpha finished card, and recomputes badge from (2) to (1)!
  h.setCurrentProject({ id: 'proj-beta' });
  h.watcher.render();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-run_done:run-alpha-fin:completed',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');
  assert.equal(
    alphaQuestionDesktop?.closed,
    true,
    'old project question desktop notification must be closed on project switch',
  );
  assert.equal(
    alphaFinishedDesktop?.closed,
    false,
    'finished toast desktop notification remains untouched',
  );

  // Let proj-beta baseline settle
  await nextTurn();
  await nextTurn();
  h.watcher.render();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-run_done:run-alpha-fin:completed',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  // New question arrives in proj-beta -> combines with unread finished card for exact (2) badge
  inputsByRunState.set('run-beta-q', [
    {
      id: 'inp-beta-1',
      runId: 'run-beta-q',
      kind: 'clarification',
      status: 'pending',
      prompt: 'Beta新提问',
      expiresAt: '2099-01-01T00:00:00.000Z',
      version: 1,
    },
  ]);
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-run_done:run-alpha-fin:completed',
    'session-toast-input_pending:inp-beta-1',
  ]);
  assert.equal(h.env.document.title, '(2) LocalQA - 自动化网页质量分析工作台');

  // Dismiss finished card -> badge becomes (1) for inp-beta-1
  const dismissAlphaFin = h.watcher
    .nodes()
    .find(
      (n) =>
        n.props?.['data-testid'] ===
        'btn-dismiss-toast-run_done:run-alpha-fin:completed',
    );
  assert.ok(dismissAlphaFin);
  dismissAlphaFin.props.onClick();
  h.watcher.render();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-beta-1',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');

  // Switch project again to proj-gamma -> clears inp-beta-1 and restores clean title with no badge
  const betaQuestionDesktop = h.env.desktopNotifications.find(
    (n) => n.options.tag === 'input_pending:inp-beta-1',
  );
  assert.equal(betaQuestionDesktop?.closed, false);

  h.setCurrentProject({ id: 'proj-gamma' });
  h.watcher.render();
  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');
  assert.equal(betaQuestionDesktop?.closed, true);

  h.watcher.unmount();
});

test('LQA-09 (7): switching away from Alpha hides pending question card + badge, and switching back to Alpha while still pending restores card + (1) badge without duplicate desktop Notification (while manually dismissed cards never resurrect)', async () => {
  const createdAt = new Date().toISOString();
  const runsState = [
    {
      id: 'run-alpha-stay-pending',
      projectId: 'proj-alpha',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: '项目Alpha持续待回答会话',
    },
    {
      id: 'run-beta-idle',
      projectId: 'proj-beta',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: '项目Beta空闲会话',
    },
  ];
  const inputsByRunState = new Map([
    ['run-alpha-stay-pending', []],
    ['run-beta-idle', []],
  ]);

  const h = setupWatcherAndRunStore({
    runsState,
    inputsByRunState,
    initialProjectId: 'proj-alpha',
    enableDesktopNotification: true,
  });

  // Baseline proj-alpha
  h.watcher.render();
  await nextTurn();
  await nextTurn();
  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');

  // Pending question arrives in proj-alpha -> card + (1) badge + 1 desktop Notification
  runsState[0].status = 'awaiting_input';
  inputsByRunState.set('run-alpha-stay-pending', [
    {
      id: 'inp-alpha-stay-1',
      runId: 'run-alpha-stay-pending',
      kind: 'clarification',
      status: 'pending',
      prompt: 'Alpha切走再切回仍待回答的问题',
      expiresAt: '2099-01-01T00:00:00.000Z',
      version: 1,
    },
  ]);
  await h.pollWatcher();

  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-alpha-stay-1',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');
  assert.equal(h.env.desktopNotifications.length, 1);
  assert.equal(h.env.desktopNotifications[0].closed, false);

  // Switch to proj-beta -> card is hidden, container unmounted, badge becomes clean title, desktop notification closed
  h.setCurrentProject({ id: 'proj-beta' });
  h.watcher.render();
  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.watcher.getTree(), null);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');
  assert.equal(h.env.desktopNotifications[0].closed, true);

  // Let proj-beta baseline & window focus occur while Alpha's card is hidden
  await nextTurn();
  await nextTurn();
  h.env.window.dispatchEvent({ type: 'focus' });
  h.watcher.render();
  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');

  // Switch back to proj-alpha while inp-alpha-stay-1 is STILL pending:
  // 1) Immediately restores card and (1) badge
  h.setCurrentProject({ id: 'proj-alpha' });
  h.watcher.render();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-alpha-stay-1',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');
  assert.equal(
    h.env.desktopNotifications.length,
    1,
    'must not send a duplicate 2nd desktop Notification on switch back',
  );

  // 2) After proj-alpha reconciliation poll finishes (still pending), card & (1) badge stay intact and still 1 desktop Notification
  await nextTurn();
  await nextTurn();
  h.watcher.render();
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-alpha-stay-1',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');
  assert.equal(
    h.env.desktopNotifications.length,
    1,
    'reconciliation poll must not re-fire desktop Notification',
  );

  // 3) If user manually clicks × to dismiss while still pending, switching Beta -> Alpha must NOT resurrect it
  const dismissBtn = h.watcher
    .nodes()
    .find(
      (n) =>
        n.props?.['data-testid'] ===
        'btn-dismiss-toast-input_pending:inp-alpha-stay-1',
    );
  assert.ok(dismissBtn, 'question toast dismiss button exists');
  dismissBtn.props.onClick();
  h.watcher.render();
  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');

  h.setCurrentProject({ id: 'proj-beta' });
  await nextTurn();
  await nextTurn();
  h.setCurrentProject({ id: 'proj-alpha' });
  await nextTurn();
  await nextTurn();
  h.watcher.render();
  await h.pollWatcher();
  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');
  assert.equal(h.env.desktopNotifications.length, 1);

  h.watcher.unmount();
});

test('LQA-09 (8): if Alpha question is answered (resolved) while user is away in Beta, switching back to Alpha reconciles via poll and automatically clears card and (1) badge', async () => {
  const createdAt = new Date().toISOString();
  const runsState = [
    {
      id: 'run-alpha-resolved-away',
      projectId: 'proj-alpha',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: '项目Alpha切走期间已回答会话',
    },
    {
      id: 'run-beta-other',
      projectId: 'proj-beta',
      creatorId: 'user-lqa09',
      createdAt,
      status: 'running',
      title: '项目Beta会话',
    },
  ];
  const inputsByRunState = new Map([
    ['run-alpha-resolved-away', []],
    ['run-beta-other', []],
  ]);

  const h = setupWatcherAndRunStore({
    runsState,
    inputsByRunState,
    initialProjectId: 'proj-alpha',
    enableDesktopNotification: true,
  });

  // Baseline proj-alpha
  h.watcher.render();
  await nextTurn();
  await nextTurn();

  // Pending question arrives in proj-alpha -> card + (1) badge + 1 desktop Notification
  const alphaInput = {
    id: 'inp-alpha-away-1',
    runId: 'run-alpha-resolved-away',
    kind: 'clarification',
    status: 'pending',
    prompt: '切走期间将被回答的问题',
    expiresAt: '2099-01-01T00:00:00.000Z',
    version: 1,
  };
  runsState[0].status = 'awaiting_input';
  inputsByRunState.set('run-alpha-resolved-away', [alphaInput]);
  await h.pollWatcher();

  assert.deepEqual(h.getToastTestIds(), [
    'session-toast-input_pending:inp-alpha-away-1',
  ]);
  assert.equal(h.env.document.title, '(1) LocalQA - 自动化网页质量分析工作台');
  assert.equal(h.env.desktopNotifications.length, 1);

  // Switch to proj-beta -> hidden & clean badge
  h.setCurrentProject({ id: 'proj-beta' });
  await nextTurn();
  await nextTurn();
  h.watcher.render();
  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');

  // While user is in proj-beta, Alpha's question is answered (status becomes 'resolved')
  runsState[0].status = 'running';
  inputsByRunState.set('run-alpha-resolved-away', [
    {
      ...alphaInput,
      status: 'resolved',
      version: 2,
    },
  ]);

  // Switch back to proj-alpha -> immediate pollOnce reconciles listRunInputs and clears stale card + (1) badge
  h.setCurrentProject({ id: 'proj-alpha' });
  await nextTurn();
  await nextTurn();
  h.watcher.render();

  assert.deepEqual(h.getToastTestIds(), []);
  assert.equal(h.watcher.getTree(), null);
  assert.equal(h.env.document.title, 'LocalQA - 自动化网页质量分析工作台');
  assert.equal(h.env.desktopNotifications.length, 1);

  h.watcher.unmount();
});
