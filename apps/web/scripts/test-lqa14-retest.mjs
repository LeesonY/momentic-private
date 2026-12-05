// Offline unit & integration tests for LQA-14.1 & webfix2 (#1, #5, #6):
// - Retest polling stop condition driven by session runStatus (not outcome === 'pending'),
//   plus one-time final settle pull upon entering terminal status
// - >= 10s default poll interval, document.hidden pause + immediate visible pull/resume,
//   and exponential backoff on consecutive silent poll errors (capped at 60s)
// - Version guard (refreshed.version >= prev.version) on FindingDetailPage silent refresh
// Pure Node test: no browser, no external services, no database.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';

const require = createRequire(new URL('../package.json', import.meta.url));
const { transformSync } = createRequire(require.resolve('vite'))('esbuild');

function compileTsxModule(relPath, moduleMap, vmGlobals = {}) {
  const source = readFileSync(new URL(relPath, import.meta.url), 'utf8');
  const compiled = transformSync(source, {
    loader: 'tsx',
    format: 'cjs',
  }).code;
  const mod = { exports: {} };
  const globalNames = Object.keys(vmGlobals);
  new Function('require', 'module', 'exports', ...globalNames, compiled)(
    (specifier) => {
      if (!(specifier in moduleMap)) {
        throw new Error(`Unexpected import "${specifier}" in ${relPath}`);
      }
      return moduleMap[specifier];
    },
    mod,
    mod.exports,
    ...globalNames.map((k) => vmGlobals[k]),
  );
  return mod.exports;
}

function createMiniReactRuntime() {
  let activeFiber = null;
  const fibers = new Map();

  const depsChanged = (prev, next) =>
    !prev ||
    !next ||
    prev.length !== next.length ||
    prev.some((v, i) => !Object.is(v, next[i]));

  const React = {
    Fragment: Symbol.for('mini.fragment'),
    createElement(type, props, ...children) {
      const normalizedProps = { ...(props ?? {}) };
      if (children.length === 1) {
        normalizedProps.children = children[0];
      } else if (children.length > 1) {
        normalizedProps.children = children;
      }
      return { __isElement: true, type, props: normalizedProps };
    },
    useState(initial) {
      const fiber = activeFiber;
      const idx = fiber.cursor++;
      if (!fiber.slots[idx]) {
        fiber.slots[idx] = {
          kind: 'state',
          value: typeof initial === 'function' ? initial() : initial,
        };
      }
      const slot = fiber.slots[idx];
      const setter = (next) => {
        const nextVal = typeof next === 'function' ? next(slot.value) : next;
        slot.value = nextVal;
      };
      return [slot.value, setter];
    },
    useRef(initial) {
      const fiber = activeFiber;
      const idx = fiber.cursor++;
      if (!fiber.slots[idx]) {
        fiber.slots[idx] = { kind: 'ref', value: { current: initial } };
      }
      return fiber.slots[idx].value;
    },
    useMemo(factory, deps) {
      const fiber = activeFiber;
      const idx = fiber.cursor++;
      const slot = fiber.slots[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        fiber.slots[idx] = { kind: 'memo', deps, value: factory() };
      }
      return fiber.slots[idx].value;
    },
    useCallback(cb, deps) {
      return React.useMemo(() => cb, deps);
    },
    useEffect(effect, deps) {
      const fiber = activeFiber;
      const idx = fiber.cursor++;
      const slot = fiber.slots[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        fiber.pendingEffects.push({ idx, effect, deps });
      }
    },
  };

  function cleanupFiber(fiber) {
    for (let i = fiber.slots.length - 1; i >= 0; i--) {
      const slot = fiber.slots[i];
      if (slot?.kind === 'effect' && typeof slot.cleanup === 'function') {
        const fn = slot.cleanup;
        slot.cleanup = undefined;
        fn();
      }
    }
  }

  function renderNode(node, path, seenPaths, effectQueue) {
    if (node === null || node === undefined || typeof node === 'boolean') {
      return null;
    }
    if (typeof node === 'string' || typeof node === 'number') {
      return String(node);
    }
    if (Array.isArray(node)) {
      return node
        .map((child, idx) =>
          renderNode(child, `${path}[${idx}]`, seenPaths, effectQueue),
        )
        .filter((item) => item !== null);
    }
    if (!node.__isElement) {
      return node;
    }
    if (node.type === React.Fragment) {
      return renderNode(
        node.props.children,
        `${path}.frag`,
        seenPaths,
        effectQueue,
      );
    }
    if (typeof node.type === 'function') {
      const compName = node.type.displayName || node.type.name || 'Anon';
      const fiberKey = `${path}:${compName}`;
      seenPaths.add(fiberKey);
      let fiber = fibers.get(fiberKey);
      if (!fiber) {
        fiber = { key: fiberKey, slots: [], cursor: 0, pendingEffects: [] };
        fibers.set(fiberKey, fiber);
      }
      const prevFiber = activeFiber;
      activeFiber = fiber;
      fiber.cursor = 0;
      fiber.pendingEffects = [];
      let rendered;
      try {
        rendered = node.type(node.props);
      } finally {
        activeFiber = prevFiber;
      }
      effectQueue.push(fiber);
      return renderNode(rendered, fiberKey, seenPaths, effectQueue);
    }
    const nextProps = { ...node.props };
    for (const propName of [
      'children',
      'action',
      'actions',
      'title',
      'eyebrow',
    ]) {
      if (propName in nextProps && nextProps[propName] !== undefined) {
        nextProps[propName] = renderNode(
          nextProps[propName],
          `${path}.${propName}`,
          seenPaths,
          effectQueue,
        );
      }
    }
    return { __isHost: true, type: node.type, props: nextProps };
  }

  function mount(RootComponent, initialProps = {}) {
    let currentProps = initialProps;
    let tree = null;

    const render = (overrideProps) => {
      if (overrideProps !== undefined) {
        currentProps = overrideProps;
      }
      const seenPaths = new Set();
      const effectQueue = [];
      tree = renderNode(
        React.createElement(RootComponent, currentProps),
        'root',
        seenPaths,
        effectQueue,
      );

      for (const [key, fiber] of [...fibers.entries()]) {
        if (!seenPaths.has(key)) {
          cleanupFiber(fiber);
          fibers.delete(key);
        }
      }

      for (const fiber of effectQueue) {
        for (const pending of fiber.pendingEffects) {
          const prev = fiber.slots[pending.idx];
          if (prev?.kind === 'effect' && typeof prev.cleanup === 'function') {
            prev.cleanup();
          }
          const cleanup = pending.effect();
          fiber.slots[pending.idx] = {
            kind: 'effect',
            deps: pending.deps,
            cleanup: typeof cleanup === 'function' ? cleanup : undefined,
          };
        }
        fiber.pendingEffects = [];
      }
      return tree;
    };

    const unmount = () => {
      for (const fiber of [...fibers.values()].reverse()) {
        cleanupFiber(fiber);
      }
      fibers.clear();
      tree = null;
    };

    const collectHostNodes = () => {
      const out = [];
      const visit = (n) => {
        if (!n) return;
        if (Array.isArray(n)) {
          n.forEach(visit);
          return;
        }
        if (typeof n === 'object' && n.__isHost) {
          out.push(n);
          visit(n.props.eyebrow);
          visit(n.props.title);
          visit(n.props.actions);
          visit(n.props.action);
          visit(n.props.children);
        }
      };
      visit(tree);
      return out;
    };

    const textOf = (n) => {
      if (n === null || n === undefined || typeof n === 'boolean') return '';
      if (typeof n === 'string' || typeof n === 'number') return String(n);
      if (Array.isArray(n)) return n.map(textOf).join('');
      if (typeof n === 'object' && n.__isHost) {
        return [
          textOf(n.props.eyebrow),
          textOf(n.props.title),
          textOf(n.props.children),
          textOf(n.props.action),
          textOf(n.props.actions),
        ].join('');
      }
      return '';
    };

    const findByTestId = (testId) => {
      const matches = collectHostNodes().filter(
        (n) => n.props['data-testid'] === testId,
      );
      if (matches.length !== 1) {
        const available = collectHostNodes()
          .map((n) => n.props['data-testid'])
          .filter(Boolean);
        assert.equal(
          matches.length,
          1,
          `Expected 1 node with data-testid="${testId}", found ${matches.length}. Available: [${available.join(', ')}]`,
        );
      }
      return matches[0];
    };

    const queryByTestId = (testId) =>
      collectHostNodes().find((n) => n.props['data-testid'] === testId) ?? null;

    return {
      render,
      unmount,
      collectHostNodes,
      findByTestId,
      queryByTestId,
      textOf,
      allText: () => textOf(tree),
    };
  }

  return { React, mount };
}

function createFakeEnvironment({
  initiallyHidden = false,
  initialNow = Date.parse('2026-12-05T00:00:00.000Z'),
} = {}) {
  let nextTimerId = 1;
  let currentNow = initialNow;
  const timeouts = new Map();
  const intervals = new Map();
  const winListeners = new Map();
  const docListeners = new Map();
  let hiddenState = Boolean(initiallyHidden);
  let visibilityStateValue = hiddenState ? 'hidden' : 'visible';

  const FakeDate = class extends Date {
    constructor(...args) {
      if (args.length === 0) {
        super(currentNow);
      } else {
        super(...args);
      }
    }
    static now() {
      return currentNow;
    }
  };

  const document = {
    get hidden() {
      return hiddenState;
    },
    set hidden(val) {
      hiddenState = Boolean(val);
      visibilityStateValue = hiddenState ? 'hidden' : 'visible';
    },
    get visibilityState() {
      return visibilityStateValue;
    },
    set visibilityState(val) {
      visibilityStateValue = val;
      hiddenState = val !== 'visible';
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(docListeners.get(type) ?? [])]) {
        fn();
      }
    },
    listenerCount(type) {
      return docListeners.get(type)?.size ?? 0;
    },
  };

  const window = {
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timeouts.set(id, { id, fn, ms });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    setInterval(fn, ms) {
      const id = nextTimerId++;
      intervals.set(id, { id, fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(winListeners.get(type) ?? [])]) {
        fn();
      }
    },
    listenerCount(type) {
      return winListeners.get(type)?.size ?? 0;
    },
  };

  return {
    window,
    document,
    Date: FakeDate,
    now: () => currentNow,
    advanceTime: (ms) => {
      currentNow += ms;
      return currentNow;
    },
    activeTimerCount: () => timeouts.size + intervals.size,
    activeTimeoutCount: () => timeouts.size,
    activeIntervalCount: () => intervals.size,
    activeTimeouts: () => [...timeouts.values()],
    tickTimers: () => {
      const due = [...timeouts.values()];
      for (const entry of due) {
        if (timeouts.has(entry.id)) {
          timeouts.delete(entry.id);
          entry.fn();
        }
      }
      for (const entry of [...intervals.values()]) {
        entry.fn();
      }
    },
  };
}

function flushAsync(turns = 6) {
  let chain = Promise.resolve();
  for (let i = 0; i < turns; i++) {
    chain = chain.then(() => nextTurn());
  }
  return chain;
}

function createDetailHarness({
  initialFinding,
  onGetFinding,
  onListFindingRetests,
  onRetestFinding,
  onGetRun,
  onDraftZentaoBug,
  initialRouteParams,
  initiallyHidden = false,
}) {
  const { React, mount } = createMiniReactRuntime();
  const env = createFakeEnvironment({ initiallyHidden });
  let routeState = {
    route: 'finding-detail',
    routeParams: initialRouteParams ?? {
      findingId: initialFinding.id,
      runId: initialFinding.runId,
      from: 'findings',
    },
  };
  const navigated = [];
  let latestTriageProps = null;
  let latestZentaoProps = null;

  const apiCalls = {
    getFinding: [],
    listFindingRetests: [],
    retestFinding: [],
    getRun: [],
    draftZentaoBug: [],
  };

  const api = {
    async getFinding(id) {
      apiCalls.getFinding.push(id);
      return onGetFinding(id, apiCalls.getFinding.length);
    },
    async listFindingRetests(id) {
      apiCalls.listFindingRetests.push(id);
      return onListFindingRetests(id, apiCalls.listFindingRetests.length);
    },
    async retestFinding(id) {
      apiCalls.retestFinding.push(id);
      return onRetestFinding(id, apiCalls.retestFinding.length);
    },
    async getRun(id) {
      apiCalls.getRun.push(id);
      return onGetRun ? onGetRun(id, apiCalls.getRun.length) : null;
    },
    async draftZentaoBug(id) {
      apiCalls.draftZentaoBug.push(id);
      if (!onDraftZentaoBug) {
        throw new Error('draftZentaoBug not configured');
      }
      return onDraftZentaoBug(id, apiCalls.draftZentaoBug.length);
    },
  };

  const useApp = () => ({
    routeParams: routeState.routeParams,
    setRoute(route, params = {}) {
      navigated.push({ route, params });
      routeState = { route, routeParams: params };
    },
  });

  const Section = ({ title, description, actions, testId, children }) =>
    React.createElement(
      'section',
      { 'data-testid': testId },
      React.createElement('header', null, title, description, actions),
      children,
    );

  const Alert = ({ tone = 'info', title, action, role, testId, children }) =>
    React.createElement(
      'div',
      { 'data-testid': testId, 'data-tone': tone, role },
      title ? React.createElement('strong', null, title) : null,
      children,
      action,
    );

  const AppIcon = ({ name }) => React.createElement('i', { 'data-icon': name });

  const Page = ({ testId, eyebrow, title, actions, children }) =>
    React.createElement(
      'main',
      { 'data-testid': testId },
      React.createElement('div', { 'data-testid': 'page-eyebrow' }, eyebrow),
      React.createElement('h1', { 'data-testid': 'page-title' }, title),
      React.createElement('div', { 'data-testid': 'page-actions' }, actions),
      children,
    );

  const StatusBadge = ({ status }) =>
    React.createElement(
      'span',
      { 'data-testid': 'finding-status-badge' },
      status,
    );

  const EmptyState = ({ title }) =>
    React.createElement('div', { 'data-testid': 'empty-state' }, title);

  const vmGlobals = {
    window: env.window,
    document: env.document,
    Date: env.Date,
    setTimeout: env.window.setTimeout,
    clearTimeout: env.window.clearTimeout,
  };

  const retestsModule = compileTsxModule(
    '../src/components/findings/FindingRetestsSection.tsx',
    {
      react: React,
      '../../api/index.ts': { defaultApiClient: api },
      '../../state/AppContext.tsx': { useApp },
      '../ui/Section.tsx': { Section },
      '../ui/Alert.tsx': { Alert },
      '../ui/AppIcon.tsx': { AppIcon },
      '../models/ProjectModelPicker.tsx': { ProjectModelPicker: () => null },
    },
    vmGlobals,
  );

  const findingDedupModule = compileTsxModule(
    '../src/components/session/findingDedup.ts',
    {},
  );
  const findingLabelsModule = compileTsxModule(
    '../src/components/session/findingLabels.ts',
    { './findingDedup.ts': findingDedupModule },
  );

  const detailModule = compileTsxModule(
    '../src/pages/FindingDetailPage.tsx',
    {
      react: React,
      '../state/AppContext.tsx': { useApp },
      '../api/index.ts': { defaultApiClient: api },
      '../components/layout/Page.tsx': { Page },
      '../components/ui/Badge.tsx': { StatusBadge },
      '../components/ui/Section.tsx': { Section },
      '../components/ui/AppIcon.tsx': { AppIcon },
      '../components/ui/EmptyState.tsx': { EmptyState },
      '../components/ui/Alert.tsx': { Alert },
      '../components/workbench/FindingEvidencePanel.tsx': {
        FindingEvidencePanel: () =>
          React.createElement('div', { 'data-testid': 'evidence-panel' }),
      },
      '../components/recording/RecordingPlayer.tsx': {
        RecordingPlayer: () =>
          React.createElement('div', { 'data-testid': 'recording-player' }),
      },
      '../components/recording/useTaskRecording.ts': {
        useTaskRecording: () => ({
          loading: false,
          error: null,
          playable: false,
          recording: null,
          payload: null,
          warnings: [],
          stepsError: null,
          stepsTruncated: false,
          steps: [],
        }),
      },
      '../components/workbench/TriageModal.tsx': {
        TriageModal: (props) => {
          latestTriageProps = props;
          return null;
        },
      },
      '../components/findings/ZentaoBugModal.tsx': {
        ZentaoBugModal: (props) => {
          latestZentaoProps = props;
          return null;
        },
      },
      '../components/findings/FindingRetestsSection.tsx': retestsModule,
      '../components/session/findingDedup.ts': findingDedupModule,
      '../components/session/findingLabels.ts': findingLabelsModule,
    },
    vmGlobals,
  );

  const app = mount(detailModule.FindingDetailPage);

  return {
    ...app,
    React,
    mount,
    env,
    apiCalls,
    navigated,
    retestsModule,
    detailModule,
    getTriageProps: () => latestTriageProps,
    getZentaoProps: () => latestZentaoProps,
    setRouteParams(nextParams) {
      routeState = { ...routeState, routeParams: nextParams };
    },
  };
}

function makeFinding(overrides = {}) {
  return {
    id: 'f1467bbf-3fe6-46cd-9a8b-e306699fe247',
    runId: '07342ddd-1183-4409-a247-e281dffd969a',
    caseIds: ['8f4e53ee'],
    kind: 'functional',
    status: 'confirmed',
    title: '第二条供应链预警的详情缺少可核对的漏洞标识',
    severity: 'medium',
    expected: '详情抽屉展示漏洞编号与漏洞名称',
    actual: '详情抽屉缺少漏洞编号且漏洞名称为空',
    expectedSource: 'domain_inference',
    reproSteps: ['进入供应链预警列表', '点击第二条详情图标'],
    evidenceRefs: [],
    reproductionRef: null,
    triageDisposition: 'closed',
    externalIssue: {
      system: 'zentao',
      id: '3',
      url: 'http://zentao.local/bug-view-3.html',
      status: 'resolved',
    },
    version: 5,
    ...overrides,
  };
}

test('1) auto-polls non-terminal retest silently (>=10s default interval, no loading flicker), does one final settle pull on terminal runStatus, refreshes finding body, and stops timer', async () => {
  let findingState = makeFinding({
    triageDisposition: 'closed',
    version: 5,
  });

  let pollMode = 'initial-pending';
  let pendingDeferred = null;

  const h = createDetailHarness({
    initialFinding: findingState,
    onGetFinding: async () => ({ ...findingState }),
    onListFindingRetests: async () => {
      if (pollMode === 'initial-pending') {
        return {
          items: [
            {
              runId: '750d307e-c830-4e46-a957-25f6ead6dbd9',
              runTitle: '复测：供应链预警漏洞标识',
              runStatus: 'running',
              createdAt: '2026-12-04T22:28:15.000Z',
              outcome: 'pending',
              caseId: '900d8c2c',
              recurrenceFindingId: null,
            },
          ],
        };
      }
      if (pollMode === 'mid-flight-pending') {
        return new Promise((resolve) => {
          pendingDeferred = resolve;
        });
      }
      return {
        items: [
          {
            runId: '750d307e-c830-4e46-a957-25f6ead6dbd9',
            runTitle: '复测：供应链预警漏洞标识',
            runStatus: 'completed',
            createdAt: '2026-12-04T22:28:15.000Z',
            outcome: 'recurred',
            caseId: '900d8c2c',
            recurrenceFindingId: 'd989117b-2ed0-4b99-82ac-a17e1e61134b',
          },
        ],
      };
    },
    onRetestFinding: async () => {
      throw new Error('should not call retestFinding');
    },
  });

  assert.ok(
    h.retestsModule.RETEST_POLL_INTERVAL_MS >= 10_000,
    `Expected RETEST_POLL_INTERVAL_MS >= 10000, got ${h.retestsModule.RETEST_POLL_INTERVAL_MS}`,
  );

  // Mount & resolve initial finding load -> triggers initial retests load
  h.render();
  await flushAsync();
  h.render();
  await flushAsync();
  h.render();

  assert.equal(h.apiCalls.getFinding.length, 1);
  assert.equal(h.apiCalls.listFindingRetests.length, 1);
  assert.equal(
    h.textOf(
      h.findByTestId(
        'finding-retest-outcome-750d307e-c830-4e46-a957-25f6ead6dbd9',
      ),
    ),
    '复测中',
  );
  assert.ok(h.allText().includes('审查状态 已关闭'));

  // Active one-shot setTimeout is scheduled (not setInterval) with >= 10s interval
  assert.equal(h.env.activeIntervalCount(), 0);
  assert.equal(h.env.activeTimeoutCount(), 1);
  const [timeoutInfo] = h.env.activeTimeouts();
  assert.ok(
    timeoutInfo.ms >= 10_000,
    `Expected default poll timeout >= 10000ms, got ${timeoutInfo.ms}ms`,
  );

  // Tick 1: hold request mid-flight and verify NO loading flicker!
  pollMode = 'mid-flight-pending';
  h.env.tickTimers();
  h.render();

  assert.equal(h.apiCalls.listFindingRetests.length, 2);
  assert.equal(
    h.findByTestId('btn-refresh-retests').props.disabled,
    false,
    'Silent background poll must NOT disable refresh button or set loading=true',
  );
  assert.equal(
    h.queryByTestId('finding-retests-loading'),
    null,
    'Silent background poll must NOT flash loading placeholder',
  );

  // Overlapping focus event while request is still in-flight is skipped cleanly
  h.env.window.emit('focus');
  assert.equal(
    h.apiCalls.listFindingRetests.length,
    2,
    'In-flight guard prevents overlapping silent polls',
  );

  // Resolve tick 1 still as running -> no extra getFinding call, next timeout is scheduled
  pendingDeferred({
    items: [
      {
        runId: '750d307e-c830-4e46-a957-25f6ead6dbd9',
        runTitle: '复测：供应链预警漏洞标识',
        runStatus: 'running',
        createdAt: '2026-12-04T22:28:15.000Z',
        outcome: 'pending',
        caseId: '900d8c2c',
        recurrenceFindingId: null,
      },
    ],
  });
  await flushAsync();
  h.render();
  assert.equal(
    h.apiCalls.getFinding.length,
    1,
    'Does not re-fetch finding while retest session is still running',
  );
  assert.equal(h.env.activeTimeoutCount(), 1);

  // Backend finishes retest: finding disposition & externalIssue also updated on server
  findingState = makeFinding({
    triageDisposition: 'accepted',
    externalIssue: {
      system: 'zentao',
      id: '3',
      url: 'http://zentao.local/bug-view-3.html',
      status: 'active',
    },
    version: 6,
  });
  pollMode = 'settled-recurred';

  // Tick 2: silent poll observes runStatus === 'completed', does one final settle pull, and stops
  h.env.tickTimers();
  await flushAsync();
  h.render();
  await flushAsync();
  h.render();

  // Call 3 detected terminal transition + Call 4 performed the one-time final settle pull
  assert.equal(h.apiCalls.listFindingRetests.length, 4);

  // 1) Outcome label automatically updated to '仍能复现' & recurrence link rendered
  assert.equal(
    h.textOf(
      h.findByTestId(
        'finding-retest-outcome-750d307e-c830-4e46-a957-25f6ead6dbd9',
      ),
    ),
    '仍能复现',
  );
  assert.ok(
    h.queryByTestId(
      'finding-retest-recurrence-link-d989117b-2ed0-4b99-82ac-a17e1e61134b',
    ),
    'Recurrence finding button appears automatically',
  );

  // 2) FindingDetailPage silently refreshed finding body once
  assert.equal(h.apiCalls.getFinding.length, 2);
  assert.ok(h.allText().includes('审查状态 已确认是问题'));
  assert.equal(h.textOf(h.findByTestId('zentao-issue-status')), '激活');

  // 3) Polling timer & listeners automatically stopped once session reached terminal status!
  assert.equal(h.env.activeTimerCount(), 0);
  assert.equal(h.env.document.listenerCount('visibilitychange'), 0);
  assert.equal(h.env.window.listenerCount('focus'), 0);

  // Further ticks or focus events make zero extra requests
  h.env.tickTimers();
  h.env.window.emit('focus');
  await flushAsync();
  assert.equal(h.apiCalls.listFindingRetests.length, 4);
  assert.equal(h.apiCalls.getFinding.length, 2);

  h.unmount();
});

test('2) outcome === pending with terminal runStatus (failed / cancelled) never polls on mount and stops after settle pull when an active run fails', async () => {
  const findingState = makeFinding({ version: 5 });

  // Part A: Mounting with historical pending outcomes whose sessions already failed / cancelled
  const hHistorical = createDetailHarness({
    initialFinding: findingState,
    onGetFinding: async () => ({ ...findingState }),
    onListFindingRetests: async () => ({
      items: [
        {
          runId: 'run-hist-failed',
          runTitle: '失败的复测会话',
          runStatus: 'failed',
          createdAt: '2026-12-04T22:00:00.000Z',
          outcome: 'pending',
          caseId: null,
          recurrenceFindingId: null,
        },
        {
          runId: 'run-hist-cancelled',
          runTitle: '已取消的复测会话',
          runStatus: 'cancelled',
          createdAt: '2026-12-04T21:50:00.000Z',
          outcome: 'pending',
          caseId: null,
          recurrenceFindingId: null,
        },
      ],
    }),
    onRetestFinding: async () => null,
  });

  hHistorical.render();
  await flushAsync();
  hHistorical.render();
  await flushAsync();
  hHistorical.render();

  assert.equal(
    hHistorical.apiCalls.listFindingRetests.length,
    1,
    'Historical terminal pending records must NOT trigger extra settle pull or polling loop',
  );
  assert.equal(
    hHistorical.env.activeTimerCount(),
    0,
    'Must NOT schedule polling timer when all retest runs are already terminal (failed/cancelled)',
  );
  assert.equal(hHistorical.env.document.listenerCount('visibilitychange'), 0);
  assert.equal(hHistorical.env.window.listenerCount('focus'), 0);
  hHistorical.unmount();

  // Part B: Newly triggered running session crashes to failed while outcome remains pending
  let activeRunStatus = 'running';
  const hActiveFail = createDetailHarness({
    initialFinding: findingState,
    onGetFinding: async () => ({ ...findingState }),
    onListFindingRetests: async () => ({
      items: [
        {
          runId: 'run-live-fail',
          runTitle: '执行中崩溃的复测',
          runStatus: activeRunStatus,
          createdAt: '2026-12-04T23:00:00.000Z',
          outcome: 'pending',
          caseId: 'case-live-fail',
          recurrenceFindingId: null,
        },
      ],
    }),
    onRetestFinding: async () => ({
      id: 'run-live-fail',
      projectId: 'proj-1',
      creatorId: 'user-1',
      targetUrl: 'http://target.local',
      status: 'running',
      phase: 'execute',
      completion: 'none',
      terminationReason: null,
      contextVersion: 1,
      effectiveConfig: { allowedOrigins: ['http://target.local'] },
      budgetUsed: {
        activeSeconds: 0,
        actions: 0,
        modelCalls: 0,
        reproductions: 0,
        totalTokens: 0,
      },
      createdAt: '2026-12-04T23:00:00.000Z',
      updatedAt: '2026-12-04T23:00:00.000Z',
      version: 1,
      title: '执行中崩溃的复测',
    }),
    onGetRun: async () => ({
      id: 'run-live-fail',
      status: activeRunStatus,
      title: '执行中崩溃的复测',
    }),
  });

  hActiveFail.render();
  await flushAsync();
  hActiveFail.render();
  await flushAsync();
  hActiveFail.render();

  hActiveFail.findByTestId('btn-retest-finding').props.onClick();
  await flushAsync();
  hActiveFail.render();

  assert.equal(hActiveFail.env.activeTimeoutCount(), 1);
  assert.ok(
    hActiveFail
      .textOf(hActiveFail.findByTestId('finding-retest-notice'))
      .includes('已开始复测'),
  );

  // Session crashes -> runStatus becomes 'failed', outcome left as 'pending' by backend
  activeRunStatus = 'failed';
  const callsBeforeFailTick = hActiveFail.apiCalls.listFindingRetests.length;
  hActiveFail.env.tickTimers();
  await flushAsync();
  hActiveFail.render();
  await flushAsync();
  hActiveFail.render();

  // Did poll + 1 final settle pull, updated notice to failure, and stopped polling!
  assert.equal(
    hActiveFail.apiCalls.listFindingRetests.length,
    callsBeforeFailTick + 2,
  );
  assert.ok(
    hActiveFail
      .textOf(hActiveFail.findByTestId('finding-retest-notice'))
      .includes('复测会话执行失败'),
  );
  assert.equal(
    hActiveFail.env.activeTimerCount(),
    0,
    'Polling must stop after settle pull even when failed session leaves outcome === pending',
  );

  hActiveFail.unmount();
});

test('3) running session continues polling across mid-run outcome changes (inconclusive -> fixed) until runStatus reaches terminal, then pulls once more and stops', async () => {
  let findingState = makeFinding({
    triageDisposition: 'accepted',
    version: 3,
  });

  let stage = 'round1-inconclusive-running';
  let settlePullCount = 0;

  const h = createDetailHarness({
    initialFinding: findingState,
    onGetFinding: async () => ({ ...findingState }),
    onListFindingRetests: async () => {
      if (stage === 'round1-inconclusive-running') {
        return {
          items: [
            {
              runId: 'run-multi-round',
              runTitle: '多轮复测会话',
              runStatus: 'running',
              createdAt: '2026-12-04T23:05:00.000Z',
              outcome: 'inconclusive',
              caseId: 'case-r1',
              recurrenceFindingId: null,
            },
          ],
        };
      }
      if (stage === 'round2-fixed-still-running') {
        return {
          items: [
            {
              runId: 'run-multi-round',
              runTitle: '多轮复测会话',
              runStatus: 'running',
              createdAt: '2026-12-04T23:05:00.000Z',
              outcome: 'fixed',
              caseId: 'case-r2',
              recurrenceFindingId: null,
            },
          ],
        };
      }
      // Terminal transition: first read sees completed + inconclusive, final settle pull sees completed + fixed!
      settlePullCount += 1;
      return {
        items: [
          {
            runId: 'run-multi-round',
            runTitle: '多轮复测会话',
            runStatus: 'completed',
            createdAt: '2026-12-04T23:05:00.000Z',
            outcome: settlePullCount === 1 ? 'inconclusive' : 'fixed',
            caseId: 'case-r2',
            recurrenceFindingId: null,
          },
        ],
      };
    },
    onRetestFinding: async () => ({
      id: 'run-multi-round',
      status: 'running',
      title: '多轮复测会话',
    }),
    onGetRun: async () => ({
      id: 'run-multi-round',
      status: stage === 'terminal-completed' ? 'completed' : 'running',
      title: '多轮复测会话',
    }),
  });

  h.render();
  await flushAsync();
  h.render();
  await flushAsync();
  h.render();

  // Trigger notice banner as well to verify banner stays in-progress while runStatus === 'running'
  h.findByTestId('btn-retest-finding').props.onClick();
  await flushAsync();
  h.render();

  assert.equal(
    h.textOf(h.findByTestId('finding-retest-outcome-run-multi-round')),
    '没有结论',
  );
  assert.ok(
    h.textOf(h.findByTestId('finding-retest-notice')).includes('已开始复测'),
    'Notice banner must NOT mark session settled while runStatus is still running',
  );
  assert.equal(
    h.env.activeTimeoutCount(),
    1,
    'Polling continues while runStatus === running even though outcome is inconclusive',
  );

  // Mid-run outcome changes to 'fixed', but runStatus is STILL 'running' (finalizer not done yet)
  stage = 'round2-fixed-still-running';
  h.env.tickTimers();
  await flushAsync();
  h.render();

  assert.equal(
    h.textOf(h.findByTestId('finding-retest-outcome-run-multi-round')),
    '已修复（没再复现）',
  );
  assert.equal(
    h.env.activeTimeoutCount(),
    1,
    'Polling continues while runStatus === running even after outcome became fixed',
  );
  assert.equal(
    h.apiCalls.getFinding.length,
    1,
    'Does not settle-refresh Finding until session enters terminal status',
  );

  // Session finally enters 'completed' and server closes finding
  stage = 'terminal-completed';
  findingState = makeFinding({
    triageDisposition: 'closed',
    version: 4,
  });
  h.env.tickTimers();
  await flushAsync();
  h.render();
  await flushAsync();
  h.render();

  assert.equal(
    settlePullCount,
    2,
    'Performed both terminal detection fetch and one final settle pull',
  );
  assert.equal(
    h.textOf(h.findByTestId('finding-retest-outcome-run-multi-round')),
    '已修复（没再复现）',
    'Final settle pull captured post-completion fixed outcome',
  );
  assert.ok(
    h
      .textOf(h.findByTestId('finding-retest-notice'))
      .includes('复测已完成：已修复（没再复现）'),
  );
  assert.equal(h.apiCalls.getFinding.length, 2);
  assert.ok(h.allText().includes('审查状态 已关闭'));
  assert.equal(h.env.activeTimerCount(), 0);

  h.unmount();
});

test('4) pauses timer when document.hidden is true, immediately pulls once and resumes timer when visible again, and backs off exponentially on errors up to 60s cap', async () => {
  const findingState = makeFinding();
  let shouldFailPoll = false;
  let runStatus = 'running';

  // Mount while document is initially hidden -> no timer scheduled while hidden!
  const h = createDetailHarness({
    initialFinding: findingState,
    initiallyHidden: true,
    onGetFinding: async () => ({ ...findingState }),
    onListFindingRetests: async () => {
      if (shouldFailPoll) {
        throw new Error('503 temporary gateway error');
      }
      return {
        items: [
          {
            runId: 'run-visibility-backoff',
            runTitle: '可见性与退避复测',
            runStatus,
            createdAt: '2026-12-04T23:12:00.000Z',
            outcome: runStatus === 'completed' ? 'fixed' : 'pending',
            caseId: 'case-vb',
            recurrenceFindingId: null,
          },
        ],
      };
    },
    onRetestFinding: async () => null,
  });

  // Verify pure helper formula first
  const { computeRetestPollDelayMs, RETEST_POLL_INTERVAL_MS } = h.retestsModule;
  assert.equal(computeRetestPollDelayMs(10_000, 0), 10_000);
  assert.equal(computeRetestPollDelayMs(10_000, 1), 20_000);
  assert.equal(computeRetestPollDelayMs(10_000, 2), 40_000);
  assert.equal(computeRetestPollDelayMs(10_000, 3), 60_000);
  assert.equal(computeRetestPollDelayMs(10_000, 8), 60_000);

  h.render();
  await flushAsync();
  h.render();
  await flushAsync();
  h.render();

  assert.equal(h.apiCalls.listFindingRetests.length, 1);
  assert.equal(
    h.env.activeTimerCount(),
    0,
    'No timer should run while document.hidden === true',
  );

  // Page becomes visible -> immediately pulls once silently AND schedules base interval timer!
  h.env.document.hidden = false;
  h.env.document.emit('visibilitychange');
  await flushAsync();
  h.render();

  assert.equal(
    h.apiCalls.listFindingRetests.length,
    2,
    'Returning to visible immediately pulls retests once',
  );
  assert.equal(h.env.activeTimeoutCount(), 1);
  assert.equal(h.env.activeTimeouts()[0].ms, RETEST_POLL_INTERVAL_MS);

  // Hide page again -> scheduled timer is immediately paused/cleared!
  h.env.document.hidden = true;
  h.env.document.emit('visibilitychange');
  assert.equal(
    h.env.activeTimerCount(),
    0,
    'Hiding page immediately pauses active polling timeout',
  );
  assert.equal(h.apiCalls.listFindingRetests.length, 2);

  // Show page again -> immediate pull + timer resumed at base interval
  h.env.document.hidden = false;
  h.env.document.emit('visibilitychange');
  await flushAsync();
  h.render();
  assert.equal(h.apiCalls.listFindingRetests.length, 3);
  assert.equal(h.env.activeTimeoutCount(), 1);
  assert.equal(h.env.activeTimeouts()[0].ms, RETEST_POLL_INTERVAL_MS);

  // Now simulate consecutive silent poll errors -> exponential backoff capped at 60_000ms!
  shouldFailPoll = true;

  // Error #1 -> 2x base (20_000ms)
  h.env.tickTimers();
  await flushAsync();
  h.render();
  assert.equal(
    h.queryByTestId('finding-retests-list-error'),
    null,
    'Silent poll failure must not flash error alert over existing list',
  );
  assert.equal(h.env.activeTimeoutCount(), 1);
  assert.equal(
    h.env.activeTimeouts()[0].ms,
    Math.min(60_000, RETEST_POLL_INTERVAL_MS * 2),
  );

  // Error #2 -> 4x base (40_000ms)
  h.env.tickTimers();
  await flushAsync();
  h.render();
  assert.equal(h.env.activeTimeoutCount(), 1);
  assert.equal(
    h.env.activeTimeouts()[0].ms,
    Math.min(60_000, RETEST_POLL_INTERVAL_MS * 4),
  );

  // Error #3 -> 8x base -> capped at 60_000ms!
  h.env.tickTimers();
  await flushAsync();
  h.render();
  assert.equal(h.env.activeTimeoutCount(), 1);
  assert.equal(h.env.activeTimeouts()[0].ms, 60_000);

  // Error #4 -> remains capped at 60_000ms!
  h.env.tickTimers();
  await flushAsync();
  h.render();
  assert.equal(h.env.activeTimeoutCount(), 1);
  assert.equal(h.env.activeTimeouts()[0].ms, 60_000);

  // Next poll succeeds while still running -> consecutiveErrors resets to 0 (base interval restored!)
  shouldFailPoll = false;
  h.env.tickTimers();
  await flushAsync();
  h.render();
  assert.equal(h.env.activeTimeoutCount(), 1);
  assert.equal(
    h.env.activeTimeouts()[0].ms,
    RETEST_POLL_INTERVAL_MS,
    'Successful pull resets backoff back to base interval',
  );

  // Settle session -> stops timer cleanly
  runStatus = 'completed';
  h.env.tickTimers();
  await flushAsync();
  h.render();
  await flushAsync();
  h.render();
  assert.equal(h.env.activeTimerCount(), 0);

  h.unmount();
});

test('5) FindingDetailPage silent refresh guards against overwriting newer finding.version (e.g. concurrent triage or Zentao submit)', async () => {
  const initialFinding = makeFinding({
    triageDisposition: 'open',
    externalIssue: null,
    version: 5,
  });

  let currentRetestRunId = 'run-version-guard-1';
  let retestStatus = 'running';
  let slowRefreshDeferred = null;
  let getFindingMode = 'initial';

  const h = createDetailHarness({
    initialFinding,
    onGetFinding: async () => {
      if (getFindingMode === 'initial') {
        return { ...initialFinding };
      }
      if (getFindingMode === 'slow-stale') {
        return new Promise((resolve) => {
          slowRefreshDeferred = resolve;
        });
      }
      return makeFinding({
        triageDisposition: 'closed',
        externalIssue: {
          system: 'zentao',
          id: '88',
          url: 'http://zentao.local/bug-view-88.html',
          status: 'closed',
        },
        version: 8,
      });
    },
    onListFindingRetests: async () => ({
      items: [
        {
          runId: currentRetestRunId,
          runTitle: '版本保护复测',
          runStatus: retestStatus,
          createdAt: '2026-12-04T23:15:00.000Z',
          outcome: retestStatus === 'completed' ? 'recurred' : 'pending',
          caseId: 'case-vg',
          recurrenceFindingId: null,
        },
      ],
    }),
    onRetestFinding: async () => {
      currentRetestRunId = 'run-version-guard-2';
      return {
        id: 'run-version-guard-2',
        status: 'running',
        title: '第二次复测',
      };
    },
    onGetRun: async () => null,
  });

  h.render();
  await flushAsync();
  h.render();
  await flushAsync();
  h.render();

  assert.ok(h.allText().includes('审查状态 待审核'));
  assert.equal(h.queryByTestId('zentao-issue-link'), null);

  // Retest finishes -> triggers silent getFinding refresh which stays in-flight (slow network)
  getFindingMode = 'slow-stale';
  retestStatus = 'completed';
  h.env.tickTimers();
  await flushAsync();
  h.render();

  assert.equal(typeof slowRefreshDeferred, 'function');

  // While slow getFinding is in flight, user submits a triage decision bumping finding to version 7!
  const userTriagedFinding = makeFinding({
    triageDisposition: 'works_as_intended',
    externalIssue: {
      system: 'zentao',
      id: '88',
      url: 'http://zentao.local/bug-view-88.html',
      status: 'active',
    },
    version: 7,
  });
  h.getTriageProps().onSuccess(userTriagedFinding);
  h.render();

  assert.ok(h.allText().includes('审查状态 符合预期'));
  assert.ok(h.queryByTestId('zentao-issue-link'));

  // Now the slow silent refresh resolves with STALE version 6 (< 7)!
  slowRefreshDeferred(
    makeFinding({
      triageDisposition: 'accepted',
      externalIssue: null,
      version: 6,
    }),
  );
  await flushAsync();
  h.render();

  // Stale version 6 MUST NOT overwrite user's version 7 finding!
  assert.ok(
    h.allText().includes('审查状态 符合预期'),
    'Stale silent refresh (version 6 < current version 7) must NOT overwrite user triage decision',
  );
  assert.ok(
    h.queryByTestId('zentao-issue-link'),
    'Stale silent refresh must NOT wipe out newly attached externalIssue',
  );

  // Now simulate a fresh retest settling where getFinding returns version 8 (>= 7) -> MUST update!
  getFindingMode = 'fresh-v8';
  retestStatus = 'running';
  h.findByTestId('btn-retest-finding').props.onClick();
  await flushAsync();
  h.render();

  retestStatus = 'completed';
  h.env.tickTimers();
  await flushAsync();
  h.render();
  await flushAsync();
  h.render();

  assert.ok(
    h.allText().includes('审查状态 已关闭'),
    'Fresh silent refresh with version 8 (>= 7) updates finding normally',
  );

  h.unmount();
});

test('6) manual refresh displays loading state, switching findingId guards against stale responses, and standalone / 2-prop components remain backward-compatible', async () => {
  const f1 = makeFinding({ id: 'finding-a', title: '问题 A' });
  const f2 = makeFinding({ id: 'finding-b', title: '问题 B' });
  let staleF1PollResolve = null;

  const h = createDetailHarness({
    initialFinding: f1,
    onGetFinding: async (id) => (id === 'finding-a' ? { ...f1 } : { ...f2 }),
    onListFindingRetests: async (id, count) => {
      if (id === 'finding-a') {
        if (count === 1) {
          return {
            items: [
              {
                runId: 'run-a-pending',
                runTitle: '复测 A',
                runStatus: 'running',
                createdAt: '2026-12-04T23:20:00.000Z',
                outcome: 'pending',
                caseId: null,
                recurrenceFindingId: null,
              },
            ],
          };
        }
        return new Promise((resolve) => {
          staleF1PollResolve = resolve;
        });
      }
      return {
        items: [
          {
            runId: 'run-b-done',
            runTitle: '复测 B',
            runStatus: 'completed',
            createdAt: '2026-12-04T23:21:00.000Z',
            outcome: 'inconclusive',
            caseId: null,
            recurrenceFindingId: null,
          },
        ],
      };
    },
    onRetestFinding: async () => null,
  });

  h.render();
  await flushAsync();
  h.render();
  await flushAsync();
  h.render();

  assert.equal(h.env.activeTimeoutCount(), 1);
  assert.equal(h.findByTestId('btn-refresh-retests').props.disabled, false);

  // Manual click on "刷新" sets loadingRetests=true
  h.findByTestId('btn-refresh-retests').props.onClick();
  h.render();
  assert.equal(h.findByTestId('btn-refresh-retests').props.disabled, true);
  assert.equal(typeof staleF1PollResolve, 'function');

  // Switch route to finding-b before finding-a's in-flight request resolves!
  h.setRouteParams({
    findingId: 'finding-b',
    runId: f2.runId,
    from: 'findings',
  });
  h.render();
  await flushAsync();
  h.render();
  await flushAsync();
  h.render();

  staleF1PollResolve({
    items: [
      {
        runId: 'run-a-pending',
        runTitle: '复测 A',
        runStatus: 'completed',
        createdAt: '2026-12-04T23:20:00.000Z',
        outcome: 'fixed',
        caseId: null,
        recurrenceFindingId: null,
      },
    ],
  });
  await flushAsync();
  h.render();

  assert.equal(h.textOf(h.findByTestId('page-title')), '问题 B');
  assert.equal(
    h.textOf(h.findByTestId('finding-retest-outcome-run-b-done')),
    '没有结论',
  );
  assert.equal(h.queryByTestId('finding-retest-outcome-run-a-pending'), null);
  assert.equal(h.env.activeTimerCount(), 0);
  h.unmount();

  // Standalone FindingRetestsSection + 2-prop FindingRetestNotice backward compatibility
  const { React, mount } = createMiniReactRuntime();
  const env = createFakeEnvironment();
  let currentOutcome = 'pending';
  let currentRunStatus = 'running';
  const settledEvents = [];

  const standaloneModule = compileTsxModule(
    '../src/components/findings/FindingRetestsSection.tsx',
    {
      react: React,
      '../../api/index.ts': {
        defaultApiClient: {
          async listFindingRetests() {
            return {
              items: [
                {
                  runId: 'standalone-run-1',
                  runTitle: '独立组件复测',
                  runStatus: currentRunStatus,
                  createdAt: '2026-12-04T23:30:00.000Z',
                  outcome: currentOutcome,
                  caseId: null,
                  recurrenceFindingId: null,
                },
              ],
            };
          },
          async retestFinding() {
            return null;
          },
          async getRun() {
            return null;
          },
        },
      },
      '../../state/AppContext.tsx': { useApp: () => ({ setRoute() {} }) },
      '../ui/Section.tsx': {
        Section: ({ testId, title, actions, children }) =>
          React.createElement(
            'section',
            { 'data-testid': testId },
            title,
            actions,
            children,
          ),
      },
      '../ui/Alert.tsx': {
        Alert: ({ testId, tone, action, children }) =>
          React.createElement(
            'div',
            { 'data-testid': testId, 'data-tone': tone },
            children,
            action,
          ),
      },
      '../ui/AppIcon.tsx': {
        AppIcon: ({ name }) => React.createElement('i', { 'data-icon': name }),
      },
      '../models/ProjectModelPicker.tsx': {
        ProjectModelPicker: () => null,
      },
    },
    {
      window: env.window,
      document: env.document,
      setTimeout: env.window.setTimeout,
      clearTimeout: env.window.clearTimeout,
    },
  );

  function Wrapper({ noticeRun }) {
    const hookState = standaloneModule.useFindingRetest('hook-finding-1', {
      pollIntervalMs: 4500,
      onRetestSettled(settled) {
        settledEvents.push(settled);
      },
    });
    return React.createElement(
      'div',
      {
        'data-hook-outcomes': hookState.retests.map((r) => r.outcome).join(','),
      },
      React.createElement(standaloneModule.FindingRetestNotice, {
        retestNoticeRun: noticeRun,
        retestError: null,
      }),
      React.createElement(standaloneModule.FindingRetestsSection, {
        findingId: 'standalone-finding-1',
      }),
    );
  }

  const baseRun = {
    id: 'notice-run-compat',
    title: '队列兼容复测会话',
    status: 'running',
  };

  const view = mount(Wrapper, { noticeRun: baseRun });
  view.render();
  await flushAsync();
  view.render();

  assert.equal(env.activeTimeoutCount(), 2);
  assert.equal(env.activeTimeouts()[0].ms, 4500);
  assert.equal(
    env.activeTimeouts()[1].ms,
    standaloneModule.RETEST_POLL_INTERVAL_MS,
  );

  currentOutcome = 'fixed';
  currentRunStatus = 'completed';
  env.tickTimers();
  await flushAsync();
  view.render();

  assert.equal(
    view.textOf(view.findByTestId('finding-retest-outcome-standalone-run-1')),
    '已修复（没再复现）',
  );
  assert.equal(settledEvents.length, 1);
  assert.equal(settledEvents[0][0].outcome, 'fixed');
  assert.equal(env.activeTimerCount(), 0);

  view.render({ noticeRun: { ...baseRun, status: 'completed' } });
  assert.ok(
    view
      .textOf(view.findByTestId('finding-retest-notice'))
      .includes('复测已完成'),
  );
  view.render({ noticeRun: { ...baseRun, status: 'cancelled' } });
  assert.ok(
    view
      .textOf(view.findByTestId('finding-retest-notice'))
      .includes('复测已取消'),
  );
  view.render({ noticeRun: { ...baseRun, status: 'failed' } });
  assert.ok(
    view
      .textOf(view.findByTestId('finding-retest-notice'))
      .includes('复测会话执行失败'),
  );

  view.unmount();
});

test('7) stops auto-polling after 3 consecutive getRun failures when retest session is missing from retest list, resets count on success, and preserves manual refresh', async () => {
  const findingState = makeFinding({ version: 5 });
  let retestsItems = [];
  let shouldFailGetRun = true;
  let nextRetestSeq = 1;

  const h = createDetailHarness({
    initialFinding: findingState,
    onGetFinding: async () => ({ ...findingState }),
    onListFindingRetests: async () => ({ items: retestsItems }),
    onRetestFinding: async () => {
      const id = `run-missing-${nextRetestSeq++}`;
      return {
        id,
        status: 'running',
        title: `缺失复测会话 ${id}`,
      };
    },
    onGetRun: async (id) => {
      if (shouldFailGetRun) {
        throw new Error(`404 Run ${id} not found`);
      }
      return {
        id,
        status: 'running',
        title: `存活复测会话 ${id}`,
      };
    },
  });

  assert.equal(h.retestsModule.RETEST_MAX_GET_RUN_FAILURES, 3);

  // Mount initial detail page (no active retests -> 1 listFindingRetests, 0 getRun)
  h.render();
  await flushAsync();
  h.render();
  await flushAsync();
  h.render();

  assert.equal(h.apiCalls.listFindingRetests.length, 1);
  assert.equal(h.apiCalls.getRun.length, 0);
  assert.equal(h.env.activeTimerCount(), 0);

  // Part A: Trigger retest whose run is deleted/invisible (not in retests list, getRun fails)
  // Failure #1 happens inside triggerRetest()'s immediate silent loadRetests
  h.findByTestId('btn-retest-finding').props.onClick();
  await flushAsync();
  h.render();

  assert.equal(h.apiCalls.retestFinding.length, 1);
  assert.equal(h.apiCalls.listFindingRetests.length, 2);
  assert.equal(h.apiCalls.getRun.length, 1);
  assert.equal(
    h.env.activeTimeoutCount(),
    1,
    'Still polls after 1st getRun failure (< 3)',
  );

  // Tick 1 -> Failure #2 (< 3), polling continues
  h.env.advanceTime(10_000);
  h.env.tickTimers();
  await flushAsync();
  h.render();

  assert.equal(h.apiCalls.listFindingRetests.length, 3);
  assert.equal(h.apiCalls.getRun.length, 2);
  assert.equal(
    h.env.activeTimeoutCount(),
    1,
    'Still polls after 2nd getRun failure (< 3)',
  );

  // Tick 2 -> Failure #3 (=== RETEST_MAX_GET_RUN_FAILURES) -> auto-polling MUST stop!
  h.env.advanceTime(10_000);
  h.env.tickTimers();
  await flushAsync();
  h.render();

  assert.equal(h.apiCalls.listFindingRetests.length, 4);
  assert.equal(h.apiCalls.getRun.length, 3);
  assert.equal(
    h.env.activeTimerCount(),
    0,
    'Polling timer must stop immediately after 3rd consecutive getRun failure',
  );
  assert.equal(h.env.document.listenerCount('visibilitychange'), 0);
  assert.equal(h.env.window.listenerCount('focus'), 0);

  // Advancing time & firing focus / visibilitychange makes ZERO further requests
  h.env.advanceTime(60_000);
  h.env.tickTimers();
  h.env.window.emit('focus');
  h.env.document.hidden = true;
  h.env.document.emit('visibilitychange');
  h.env.document.hidden = false;
  h.env.document.emit('visibilitychange');
  await flushAsync();
  h.render();

  assert.equal(h.apiCalls.listFindingRetests.length, 4);
  assert.equal(h.apiCalls.getRun.length, 3);
  assert.equal(h.env.activeTimerCount(), 0);

  // Manual click on "刷新" (refreshRetests) still works and renders updated retest list!
  retestsItems = [
    {
      runId: 'run-manual-visible',
      runTitle: '手动刷新拉到的复测记录',
      runStatus: 'completed',
      createdAt: '2026-12-05T00:05:00.000Z',
      outcome: 'fixed',
      caseId: 'case-manual-1',
      recurrenceFindingId: null,
    },
  ];
  h.findByTestId('btn-refresh-retests').props.onClick();
  await flushAsync();
  h.render();

  assert.equal(
    h.apiCalls.listFindingRetests.length,
    5,
    'Manual refreshRetests still fetches listFindingRetests after auto-poll stopped',
  );
  assert.equal(
    h.apiCalls.getRun.length,
    3,
    'Does not keep calling getRun for exhausted runId',
  );
  assert.equal(
    h.textOf(h.findByTestId('finding-retest-outcome-run-manual-visible')),
    '已修复（没再复现）',
  );
  assert.equal(h.env.activeTimerCount(), 0);

  // Part B: Triggering a new retest gets a fresh retry budget, and intermediate getRun success resets consecutive failure count to 0
  retestsItems = [];
  shouldFailGetRun = true;
  h.findByTestId('btn-retest-finding').props.onClick();
  await flushAsync();
  h.render();
  // Failure #1 on run-missing-2
  assert.equal(h.apiCalls.getRun.length, 4);
  assert.equal(h.env.activeTimeoutCount(), 1);

  // Failure #2 on run-missing-2
  h.env.advanceTime(10_000);
  h.env.tickTimers();
  await flushAsync();
  h.render();
  assert.equal(h.apiCalls.getRun.length, 5);
  assert.equal(h.env.activeTimeoutCount(), 1);

  // Next poll succeeds -> resets consecutive failure count for run-missing-2 back to 0!
  shouldFailGetRun = false;
  h.env.advanceTime(10_000);
  h.env.tickTimers();
  await flushAsync();
  h.render();
  assert.equal(h.apiCalls.getRun.length, 6);
  assert.equal(h.env.activeTimeoutCount(), 1);

  // Now fail again: must take 3 NEW consecutive failures (#1, #2 keep polling; #3 stops)
  shouldFailGetRun = true;
  h.env.advanceTime(10_000);
  h.env.tickTimers();
  await flushAsync();
  h.render();
  assert.equal(h.apiCalls.getRun.length, 7);
  assert.equal(
    h.env.activeTimeoutCount(),
    1,
    '1st failure after reset still polls',
  );

  h.env.advanceTime(10_000);
  h.env.tickTimers();
  await flushAsync();
  h.render();
  assert.equal(h.apiCalls.getRun.length, 8);
  assert.equal(
    h.env.activeTimeoutCount(),
    1,
    '2nd failure after reset still polls',
  );

  h.env.advanceTime(10_000);
  h.env.tickTimers();
  await flushAsync();
  h.render();
  assert.equal(h.apiCalls.getRun.length, 9);
  assert.equal(
    h.env.activeTimerCount(),
    0,
    '3rd consecutive failure after reset stops polling',
  );

  h.unmount();
});
