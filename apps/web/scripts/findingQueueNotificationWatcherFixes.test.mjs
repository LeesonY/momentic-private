import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { isUnauthenticatedApiError } from '../src/components/session/workbenchState.ts';

const require = createRequire(new URL('../package.json', import.meta.url));
const { transformSync } = createRequire(require.resolve('vite'))('esbuild');

const reactFor = (hooks) => ({
  Fragment: 'Fragment',
  createElement: (type, props, ...children) => ({
    type,
    props: {
      ...props,
      ...(children.length > 0 ? { children } : {}),
    },
  }),
  ...hooks,
});

const createHookHarness = (
  component,
  React,
  props = {},
  setHooks = () => {},
  runEffects = true,
) => {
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
    if (!slots[index])
      slots[index] = { kind: 'ref', value: { current: initial } };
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
  const useEffect = (effect, deps) => {
    const index = cursor++;
    const slot = slots[index];
    if (!slot || depsChanged(slot.deps, deps)) {
      pendingEffects.push({ index, effect, deps });
    }
  };
  React.useState = useState;
  React.useRef = useRef;
  React.useMemo = useMemo;
  React.useCallback = (callback, deps) => useMemo(() => callback, deps);
  React.useEffect = useEffect;
  React.useLayoutEffect = useEffect;
  setHooks({
    useState,
    useRef,
    useMemo,
    useCallback: React.useCallback,
    useEffect,
    useLayoutEffect: useEffect,
  });

  const render = () => {
    cursor = 0;
    pendingEffects = [];
    tree = component(props);
    if (runEffects) {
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
    }
    return tree;
  };
  const nodes = () => {
    const result = [];
    const visit = (node) => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object' || !('type' in node)) return;
      result.push(node);
      visit(node.props.children);
      visit(node.props.action);
      visit(node.props.footer);
    };
    visit(tree);
    return result;
  };
  const find = (predicate) => {
    const found = nodes().filter(predicate);
    assert.equal(
      found.length,
      1,
      `expected exactly one matching element; test ids: ${nodes()
        .map((node) => node.props['data-testid'])
        .filter(Boolean)
        .join(', ')}`,
    );
    return found[0];
  };
  return { render, nodes, find };
};

const loadComponent = (
  path,
  exportName,
  imports,
  props = {},
  vmGlobals = {},
  runEffects = true,
) => {
  const hookMethods = {};
  const delegatedHooks = Object.fromEntries(
    [
      'useState',
      'useRef',
      'useMemo',
      'useCallback',
      'useEffect',
      'useLayoutEffect',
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
      if (!(specifier in imports))
        throw new Error(`Unexpected offline import: ${specifier}`);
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
    runEffects,
  );
  return { ...harness, React, ...vmGlobals };
};

const sampleFinding = (overrides = {}) => ({
  id: 'finding-undo-1',
  runId: 'run-undo-1',
  caseIds: [],
  kind: 'functional',
  status: 'confirmed',
  title: '撤销测试问题',
  severity: 'high',
  expected: '期望',
  actual: '实际',
  expectedSource: 'user_spec',
  reproSteps: ['打开页面'],
  evidenceRefs: [],
  reproductionRef: null,
  triageDisposition: 'open',
  version: 1,
  ...overrides,
});

function triageHarness({ failUndoCommitCount = 0 } = {}) {
  const finding = sampleFinding();
  const row = {
    finding,
    reviewState: 'needs_review',
    occurrences: 1,
    firstSeenAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    lastSeenRunId: finding.runId,
    lastSeenRunTitle: '撤销测试会话',
  };
  const state = { latest: finding, failUndoCommitCount };
  const calls = { previews: [], commits: [] };
  const api = {
    previewTriage: async (...args) => {
      calls.previews.push(args);
      return {
        disposition: args[1],
        reason: args[2],
        confirmationToken: 'token',
      };
    },
    commitTriage: async (id, input) => {
      calls.commits.push({ id, input });
      if (input.reason === '撤销上一次判定' && state.failUndoCommitCount > 0) {
        state.failUndoCommitCount--;
        throw new Error('暂时无法撤销');
      }
      state.latest = {
        ...state.latest,
        version: input.expectedVersion + 1,
        triageDisposition: input.disposition,
      };
      return state.latest;
    },
    getFinding: async () => state.latest,
    downloadArtifact: async () => ({}),
  };
  const labels = {
    earlierLink: () => null,
    findingStatusLabel: { confirmed: '已确认' },
    reviewStateLabel: { needs_review: '待审核' },
    severityLabel: { high: '高' },
    triageLabel: {
      open: '待审核',
      accepted: '已确认是问题',
      duplicate: '重复',
      works_as_intended: '符合预期',
      cannot_reproduce: '无法复现',
      closed: '已关闭',
    },
    zentaoBadgeText: () => '',
    zentaoStatusLabel: () => '',
  };
  const importedComponents = [
    'Alert',
    'AppIcon',
    'StatusBadge',
    'EmptyState',
    'Modal',
    'Section',
    'ZentaoBugModal',
    'FindingRetestNotice',
    'FindingRetestsSection',
  ];
  const imports = {
    '../../api/index.ts': { defaultApiClient: api },
    '../../state/AppContext.tsx': { useApp: () => ({ setRoute() {} }) },
    '../session/findingLabels.ts': labels,
    '../sessions/sessionMeta.ts': { relativeTime: () => '刚刚' },
    './FindingRetestsSection.tsx': {
      FindingRetestNotice: 'FindingRetestNotice',
      FindingRetestsSection: 'FindingRetestsSection',
      useFindingRetest: () => ({
        retesting: false,
        retestNoticeRun: null,
        retestError: null,
        retests: [],
        loadingRetests: false,
        retestsError: null,
        triggerRetest: async () => {},
        refreshRetests: async () => {},
      }),
    },
    ...Object.fromEntries(
      importedComponents
        .filter((name) =>
          ['Alert', 'AppIcon', 'EmptyState', 'Modal', 'Section'].includes(name),
        )
        .map((name) => [`../ui/${name}.tsx`, name]),
    ),
    '../ui/Badge.tsx': { StatusBadge: 'StatusBadge' },
    './ZentaoBugModal.tsx': { ZentaoBugModal: 'ZentaoBugModal' },
  };
  const page = {
    items: [row],
    nextCursor: null,
    counts: { needs_review: 1, open: 0, fixed: 0, dismissed: 0 },
  };
  const harness = loadComponent(
    '../src/components/findings/FindingTriageQueue.tsx',
    'FindingTriageQueue',
    imports,
    {
      state: 'needs_review',
      page,
      zentaoEnabled: false,
      loadingMore: false,
      onLoadMore() {},
      onRefreshList: async () => null,
      onFindingMutated(updated) {
        row.finding = updated;
      },
    },
    {},
    false,
  );
  const settle = async () => {
    await nextTurn();
    harness.render();
  };
  const triage = async (disposition = 'accepted') => {
    harness.render();
    harness
      .find(
        (node) =>
          node.props['data-testid'] === `btn-queue-triage-${disposition}`,
      )
      .props.onClick();
    harness.render();
    const form = harness.find((node) => node.type === 'form');
    form.props.onSubmit({ preventDefault() {} });
    await settle();
  };
  return { ...harness, api, calls, state, row, triage, settle };
}

test('undo is blocked with a refresh warning when the finding version changed after this action', async () => {
  const harness = triageHarness();
  await harness.triage();
  assert.equal(harness.state.latest.version, 2);
  harness.state.latest = { ...harness.state.latest, version: 3 };

  harness
    .find((node) => node.props['data-testid'] === 'btn-queue-undo')
    .props.onClick();
  await harness.settle();

  assert.equal(
    harness.calls.previews.length,
    1,
    'only the original triage preview ran',
  );
  assert.equal(harness.calls.commits.length, 1, 'no undo commit ran');
  assert.equal(
    harness.find((node) => node.props.testId === 'queue-undo-warning').props
      .children[0],
    '这个问题已被其他人改过，请刷新后再判定',
  );
  assert.equal(
    harness.find((node) => node.props['data-testid'] === 'btn-queue-undo').props
      .disabled,
    false,
    'the undo record remains available',
  );
});

test('undo also checks the action disposition and retains the record on a mismatch', async () => {
  const harness = triageHarness();
  await harness.triage();
  harness.state.latest = {
    ...harness.state.latest,
    triageDisposition: 'closed',
  };

  harness
    .find((node) => node.props['data-testid'] === 'btn-queue-undo')
    .props.onClick();
  await harness.settle();

  assert.equal(harness.calls.previews.length, 1);
  assert.equal(
    harness.find((node) => node.props['data-testid'] === 'btn-queue-undo').props
      .disabled,
    false,
  );
  assert.equal(
    harness.find((node) => node.props.testId === 'queue-undo-warning').props
      .children[0],
    '这个问题已被其他人改过，请刷新后再判定',
  );
});

test('undo of the original open disposition is requested directly, and failed requests remain retryable', async () => {
  const harness = triageHarness({ failUndoCommitCount: 1 });
  await harness.triage();
  const undoButton = () =>
    harness.find((node) => node.props['data-testid'] === 'btn-queue-undo');

  undoButton().props.onClick();
  await harness.settle();
  assert.equal(harness.calls.previews.at(-1)[1], 'open');
  assert.equal(harness.calls.commits.at(-1).input.disposition, 'open');
  assert.equal(undoButton().props.disabled, false);
  assert.equal(
    harness.find((node) => node.props.testId === 'queue-action-error').props
      .children[0],
    '撤销失败：暂时无法撤销',
  );
  assert.ok(
    !harness
      .nodes()
      .some((node) =>
        String(node.props.children ?? '').includes('接口契约暂不支持'),
      ),
  );

  undoButton().props.onClick();
  await harness.settle();
  assert.equal(harness.calls.previews.at(-1)[1], 'open');
  assert.equal(harness.state.latest.triageDisposition, 'open');
  assert.equal(
    undoButton().props.disabled,
    true,
    'successful retry removes the record',
  );
});

test('undo rebases the nearest earlier same-finding record to the restored version', async () => {
  const harness = triageHarness();
  await harness.triage('accepted');
  await harness.triage('closed');
  const undoButton = () =>
    harness.find((node) => node.props['data-testid'] === 'btn-queue-undo');

  undoButton().props.onClick();
  await harness.settle();
  assert.equal(harness.state.latest.version, 4);
  assert.equal(harness.state.latest.triageDisposition, 'accepted');
  assert.equal(harness.calls.commits.at(-1).input.expectedVersion, 3);
  assert.equal(undoButton().props.disabled, false);

  undoButton().props.onClick();
  await harness.settle();
  assert.equal(harness.state.latest.version, 5);
  assert.equal(harness.state.latest.triageDisposition, 'open');
  assert.equal(harness.calls.commits.at(-1).input.expectedVersion, 4);
  assert.equal(undoButton().props.disabled, true);
});

test('undo removes same-finding records when the earlier disposition breaks the state chain', async () => {
  const harness = triageHarness();
  await harness.triage('accepted');
  harness.row.finding = {
    ...harness.row.finding,
    triageDisposition: 'open',
  };
  await harness.triage('closed');

  harness
    .find((node) => node.props['data-testid'] === 'btn-queue-undo')
    .props.onClick();
  await harness.settle();

  assert.equal(harness.state.latest.version, 4);
  assert.equal(harness.state.latest.triageDisposition, 'open');
  assert.equal(
    harness.find((node) => node.props['data-testid'] === 'btn-queue-undo').props
      .disabled,
    true,
    'all stale undo records for this finding are removed',
  );
  assert.equal(
    harness.find((node) => node.props.testId === 'queue-undo-warning').props
      .children[0],
    '较早的撤销记录与恢复后的状态不一致，已移除该问题的过期撤销记录',
  );
});

function watcherHarness({ runs, listRunInputs, listRuns } = {}) {
  let intervalsCleared = 0;
  let expiryCalls = 0;
  const routes = [];
  let intervalCallback;
  let storageReads = 0;
  let storageWrites = 0;
  const window = {
    isSecureContext: false,
    sessionStorage: {
      getItem() {
        storageReads++;
        throw new Error('storage unavailable');
      },
      setItem() {
        storageWrites++;
        throw new Error('storage unavailable');
      },
    },
    setInterval(callback) {
      intervalCallback = callback;
      return 1;
    },
    clearInterval() {
      intervalsCleared++;
    },
  };
  const run = {
    id: 'watch-run-1',
    creatorId: 'user-1',
    createdAt: new Date().toISOString(),
    status: 'running',
    title: '通知去重测试会话',
  };
  const input = {
    id: 'watch-input-1',
    status: 'pending',
    prompt: '请回答这个问题',
  };
  let inputPoll = 0;
  const api = {
    listRuns: listRuns ?? (async () => ({ items: runs ?? [run] })),
    listRunInputs:
      listRunInputs ??
      (async () => ({
        items: inputPoll++ === 0 ? [] : [input],
      })),
  };
  const getSessionGeneration = () => (expiryCalls === 0 ? 1 : null);
  const expireSession = (generation) => {
    assert.equal(generation, getSessionGeneration());
    expiryCalls++;
    routes.push({ route: 'login', params: { sessionExpired: '1' } });
    return true;
  };
  const imports = {
    '../../api/index.ts': { defaultApiClient: api },
    '../../state/AppContext.tsx': {
      useApp: () => ({
        currentProject: { id: 'project-1' },
        currentUser: { id: 'user-1' },
        setRoute(route, params) {
          routes.push({ route, params });
        },
        getSessionGeneration,
        expireSession,
      }),
    },
    '../ui/AppIcon.tsx': { AppIcon: 'AppIcon' },
    '../sessions/sessionMeta.ts': { sessionTitle: (item) => item.title },
    '../session/workbenchState.ts': { isUnauthenticatedApiError },
  };
  const harness = loadComponent(
    '../src/components/layout/SessionNotificationWatcher.tsx',
    'SessionNotificationWatcher',
    imports,
    {},
    { window },
  );
  const poll = async () => {
    assert.equal(typeof intervalCallback, 'function');
    intervalCallback();
    await nextTurn();
    harness.render();
  };
  return {
    ...harness,
    poll,
    storageReads: () => storageReads,
    storageWrites: () => storageWrites,
    expiryCalls: () => expiryCalls,
    routes,
    intervalsCleared: () => intervalsCleared,
  };
}

test('an unauthenticated notification poll logs out, points to login and stops future polling', async () => {
  let runPolls = 0;
  let inputPolls = 0;
  const expired = Object.assign(new Error('Unauthorized'), {
    status: 401,
    code: 'UNAUTHENTICATED',
  });
  const harness = watcherHarness({
    listRuns: async () => {
      runPolls++;
      return {
        items: [
          {
            id: 'expired-session-run',
            creatorId: 'user-1',
            createdAt: new Date().toISOString(),
            status: 'running',
            title: '会话',
          },
        ],
      };
    },
    listRunInputs: async () => {
      inputPolls++;
      throw expired;
    },
  });

  harness.render();
  await nextTurn();
  assert.equal(harness.expiryCalls(), 1);
  assert.equal(harness.intervalsCleared(), 1);
  assert.deepEqual(harness.routes.at(-1), {
    route: 'login',
    params: { sessionExpired: '1' },
  });
  const pollsAtExpiry = [runPolls, inputPolls];
  await harness.poll();
  assert.deepEqual([runPolls, inputPolls], pollsAtExpiry);
});

test('an unauthenticated run-list poll also logs out and does not repeat', async () => {
  let runPolls = 0;
  const expired = Object.assign(new Error('Unauthorized'), {
    status: 401,
    code: 'UNAUTHENTICATED',
  });
  const harness = watcherHarness({
    listRuns: async () => {
      runPolls++;
      throw expired;
    },
  });
  harness.render();
  await nextTurn();
  assert.equal(runPolls, 1);
  assert.equal(harness.expiryCalls(), 1);
  assert.equal(harness.intervalsCleared(), 1);
  assert.equal(isUnauthenticatedApiError(expired), true);
  await harness.poll();
  assert.equal(runPolls, 1);
});

test('transient notification polling errors remain silent and keep the polling interval alive', async () => {
  let inputPolls = 0;
  const harness = watcherHarness({
    listRunInputs: async () => {
      inputPolls++;
      throw new Error('temporary network error');
    },
  });
  harness.render();
  for (let turn = 0; turn < 4; turn++) await nextTurn();
  assert.equal(harness.expiryCalls(), 0);
  assert.equal(harness.intervalsCleared(), 0);
  await harness.poll();
  assert.ok(inputPolls >= 2);
});

test('the notified-event ref keeps only its latest 500 keys', async () => {
  const createdAt = new Date(Date.now() + 60_000).toISOString();
  const runs = Array.from({ length: 502 }, (_, index) => ({
    id: `watch-run-${String(index + 1).padStart(3, '0')}`,
    creatorId: 'user-1',
    createdAt,
    status: 'completed',
    title: '有界通知去重测试会话',
  }));
  const harness = watcherHarness({
    runs,
    listRunInputs: async () => ({ items: [] }),
  });
  harness.render();
  await nextTurn();
  assert.equal(harness.storageWrites(), 1, 'baseline events are persisted');

  await harness.poll();
  assert.equal(
    harness.storageWrites(),
    2,
    'evicted old keys are newly remembered in memory after the 500-key cap',
  );
  assert.ok(
    harness
      .nodes()
      .some(
        (node) =>
          node.props['data-testid'] ===
          'session-toast-run_done:watch-run-001:completed',
      ),
    'the oldest event was evicted from the in-memory set and is eligible again',
  );
});

test('notification events stay deduplicated in a component ref when sessionStorage throws', async () => {
  const harness = watcherHarness();
  harness.render();
  await nextTurn();
  assert.equal(harness.storageReads(), 1);

  await harness.poll();
  assert.equal(
    harness.storageWrites(),
    1,
    'persistence failure is attempted once for the new event',
  );
  assert.equal(
    harness
      .nodes()
      .filter(
        (node) =>
          node.props['data-testid'] ===
          'session-toast-input_pending:watch-input-1',
      ).length,
    1,
  );

  await harness.poll();
  assert.equal(
    harness.storageReads(),
    1,
    'storage is only the initial optional source',
  );
  assert.equal(
    harness.storageWrites(),
    1,
    'the retained in-memory key suppresses a duplicate write',
  );
  assert.equal(
    harness
      .nodes()
      .filter(
        (node) =>
          node.props['data-testid'] ===
          'session-toast-input_pending:watch-input-1',
      ).length,
    1,
    'the same pending input is not notified a second time',
  );
});

test('bottom session notifications stack newest last above the queue action bar', async () => {
  let inputPoll = 0;
  const inputs = [
    { id: 'watch-input-older', status: 'pending', prompt: '较早的问题' },
    { id: 'watch-input-newer', status: 'pending', prompt: '较新的问题' },
  ];
  const harness = watcherHarness({
    listRunInputs: async () => ({
      items: inputPoll++ === 0 ? [] : inputs.slice(0, inputPoll - 1),
    }),
  });

  harness.render();
  await nextTurn();
  await harness.poll();
  await harness.poll();

  const container = harness.find(
    (node) =>
      node.props['data-testid'] === 'session-notification-toast-container',
  );
  assert.equal(container.props.style.position, 'fixed');
  assert.equal(container.props.style.top, undefined);
  assert.equal(
    container.props.style.bottom,
    'calc(var(--space-3) + 88px)',
    'reserves 88px above the queue bar’s 12px sticky inset',
  );
  assert.equal(container.props.style.right, 16);
  assert.ok(
    container.props.style.zIndex < 10,
    'the queue reason bar at z-index 10 stays above the toast layer',
  );
  assert.equal(container.props.style.flexDirection, 'column');
  assert.equal(container.props.style.pointerEvents, 'none');

  const toastNodes = harness
    .nodes()
    .filter((node) => node.props['data-testid']?.startsWith('session-toast-'));
  assert.deepEqual(
    toastNodes.map((node) => node.props['data-testid']),
    [
      'session-toast-input_pending:watch-input-older',
      'session-toast-input_pending:watch-input-newer',
    ],
    'newest alerts render last, at the bottom of the upward-growing stack',
  );
  assert.ok(
    toastNodes.every((node) => node.props.style.pointerEvents === 'auto'),
  );
  assert.ok(
    harness
      .nodes()
      .filter((node) =>
        [
          'btn-open-toast-run-watch-run-1',
          'btn-dismiss-toast-input_pending:watch-input-newer',
        ].includes(node.props['data-testid']),
      )
      .every((node) => typeof node.props.onClick === 'function'),
    'opening and dismissing toast interactions remain wired',
  );
});

test('project-bound settings sections remount when the selected project changes', () => {
  const environmentsSource = readFileSync(
    new URL('../src/pages/EnvironmentsPage.tsx', import.meta.url),
    'utf8',
  );
  const membersSource = readFileSync(
    new URL('../src/pages/MembersOpsPage.tsx', import.meta.url),
    'utf8',
  );

  assert.match(
    environmentsSource,
    /<ZentaoSettingsCard\s+key=\{currentProject\.id\}/,
  );
  assert.match(
    environmentsSource,
    /<NotificationSettingsCard\s+key=\{currentProject\.id\}/,
  );
  assert.match(membersSource, /<ApiKeysSection\s+key=\{currentProject\.id\}/);
});
