// Browser-free renderer and API fixtures shared by the finding retest tests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as runWaitingModule from '../src/components/sessions/runWaiting.ts';

const require = createRequire(new URL('../package.json', import.meta.url));
const { transformSync } = createRequire(require.resolve('vite'))('esbuild');

export function compileTsxModule(relPath, moduleMap, vmGlobals = {}) {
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

export function createMiniReactRuntime() {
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
      const { key, ...normalizedProps } = props ?? {};
      if (children.length === 1) {
        normalizedProps.children = children[0];
      } else if (children.length > 1) {
        normalizedProps.children = children;
      }
      return { __isElement: true, type, key, props: normalizedProps };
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
      const fiberKey = `${path}:${compName}:${node.key ?? ''}`;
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

export function createFakeEnvironment({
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

export function flushAsync(turns = 6) {
  let chain = Promise.resolve();
  for (let i = 0; i < turns; i++) {
    chain = chain.then(() => nextTurn());
  }
  return chain;
}

export function createDetailHarness({
  initialFinding,
  onGetFinding,
  onListFindingRetests,
  onRetestFinding,
  onGetRun,
  onListProjectModels = async () => ({ items: [], nextCursor: null }),
  onDraftZentaoBug,
  initialRouteParams,
  currentProject,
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
    listProjectModels: [],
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
    async retestFinding(id, modelProfileId) {
      apiCalls.retestFinding.push([id, modelProfileId]);
      return onRetestFinding(id, apiCalls.retestFinding.length);
    },
    async getRun(id) {
      apiCalls.getRun.push(id);
      if (onGetRun) return onGetRun(id, apiCalls.getRun.length);
      return id === initialFinding.runId
        ? { id, projectId: 'source-project' }
        : null;
    },
    async listProjectModels(projectId, query) {
      apiCalls.listProjectModels.push([projectId, query]);
      return onListProjectModels(projectId, query);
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
    currentProject,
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

  const modelPickerModule = compileTsxModule(
    '../src/components/models/ProjectModelPicker.tsx',
    { react: React, '../ui/AppIcon.tsx': { AppIcon } },
  );
  const retestsModule = compileTsxModule(
    '../src/components/findings/FindingRetestsSection.tsx',
    {
      react: React,
      '../../api/index.ts': { defaultApiClient: api },
      '../../state/AppContext.tsx': { useApp },
      '../ui/Section.tsx': { Section },
      '../ui/Alert.tsx': { Alert },
      '../ui/AppIcon.tsx': { AppIcon },
      '../models/ProjectModelPicker.tsx': modelPickerModule,
      '../sessions/runWaiting.ts': runWaitingModule,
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

export function makeFinding(overrides = {}) {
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
