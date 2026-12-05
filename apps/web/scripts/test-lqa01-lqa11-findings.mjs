// Offline verification for LQA-01 (frontend) and LQA-11:
// 1. LQA-01: FindingsPage Zentao sync error classification & Chinese messages
//    (only 409 VALIDATION_ERROR / unconfigured hides sync button; VERSION_CONFLICT,
//    CONFLICT, 502/403/network errors preserve sync button for retry & show Chinese;
//    silent mount auto-sync errors never hide sync button or show error alerts).
// 2. LQA-11: FindingTriageQueue 'D' (duplicate) shortcut & button, duplicate reason
//    helper picker (writes reason text only, no target link field) + pre-submit hide
//    warning ("标为重复后，这条问题会从各个列表中隐藏"), commit & 'Z' undo, updated
//    SHORTCUT_ITEMS & shortcuts modal.
// 3. LQA-11: TriageModal preview notice states detail-page triage can be re-reviewed
//    while only review-queue submissions support 'Z' undo.
// 4. LQA-11: FindingsPage switching into queue mode preserves selected ReviewState.
// Pure Node test: no browser, no network, no external services.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';

const require = createRequire(new URL('../package.json', import.meta.url));
const { transformSync } = createRequire(require.resolve('vite'))('esbuild');

function textContent(value) {
  if (Array.isArray(value)) return value.map(textContent).join('');
  if (value === null || value === undefined || typeof value === 'boolean') {
    return '';
  }
  if (typeof value === 'string' || typeof value === 'number') {
    return String(value);
  }
  if (typeof value === 'object' && 'props' in value) {
    return textContent(value.props.children);
  }
  return '';
}

function createWindowStub() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchKey(key, extra = {}) {
      let prevented = false;
      const event = {
        key,
        defaultPrevented: false,
        isComposing: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        target: { tagName: 'DIV', isContentEditable: false },
        preventDefault() {
          prevented = true;
          this.defaultPrevented = true;
        },
        ...extra,
      };
      for (const fn of [...(listeners.get('keydown') ?? [])]) {
        fn(event);
      }
      return prevented;
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function mountComponent(
  relativePath,
  exportName,
  imports,
  initialProps = {},
  vmGlobals = {},
) {
  let slots = [];
  let cursor = 0;
  let pendingEffects = [];
  let tree = null;
  let currentProps = initialProps;

  const depsChanged = (prev, next) =>
    !prev ||
    !next ||
    prev.length !== next.length ||
    prev.some((val, idx) => !Object.is(val, next[idx]));

  const React = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({
      type,
      props: {
        ...props,
        ...(children.length === 1
          ? { children: children[0] }
          : children.length > 1
            ? { children }
            : {}),
      },
    }),
    useState(initial) {
      const idx = cursor++;
      if (!slots[idx]) {
        slots[idx] = {
          kind: 'state',
          value: typeof initial === 'function' ? initial() : initial,
        };
      }
      const slot = slots[idx];
      return [
        slot.value,
        (next) => {
          slot.value = typeof next === 'function' ? next(slot.value) : next;
        },
      ];
    },
    useRef(initial) {
      const idx = cursor++;
      if (!slots[idx]) {
        slots[idx] = { kind: 'ref', value: { current: initial } };
      }
      return slots[idx].value;
    },
    useMemo(factory, deps) {
      const idx = cursor++;
      const slot = slots[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        slots[idx] = { kind: 'memo', deps, value: factory() };
      }
      return slots[idx].value;
    },
    useCallback(fn, deps) {
      return React.useMemo(() => fn, deps);
    },
    useEffect(effect, deps) {
      const idx = cursor++;
      const slot = slots[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        pendingEffects.push({ idx, effect, deps });
      }
    },
  };

  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  const compiled = transformSync(source, {
    loader: 'tsx',
    format: 'cjs',
  }).code;
  const mod = { exports: {} };
  const globalNames = Object.keys(vmGlobals);
  new Function('require', 'module', 'exports', ...globalNames, compiled)(
    (specifier) => {
      if (specifier === 'react') return React;
      if (!(specifier in imports)) {
        throw new Error(`Unexpected import in ${relativePath}: ${specifier}`);
      }
      return imports[specifier];
    },
    mod,
    mod.exports,
    ...globalNames.map((k) => vmGlobals[k]),
  );

  const render = () => {
    cursor = 0;
    pendingEffects = [];
    tree = mod.exports[exportName](currentProps);
    for (const item of pendingEffects) {
      slots[item.idx]?.cleanup?.();
      const cleanup = item.effect();
      slots[item.idx] = {
        kind: 'effect',
        deps: item.deps,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
      };
    }
    return tree;
  };

  const nodes = () => {
    const out = [];
    const visit = (node) => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object' || !('type' in node)) return;
      out.push(node);
      visit(node.props.children);
      visit(node.props.actions);
      visit(node.props.action);
      visit(node.props.footer);
      visit(node.props.title);
      visit(node.props.description);
    };
    visit(tree);
    return out;
  };

  const queryTestId = (testId) =>
    nodes().find(
      (n) =>
        n.props['data-testid'] === testId ||
        n.props.testId === testId ||
        n.props.id === testId,
    ) ?? null;

  const findTestId = (testId) => {
    const matches = nodes().filter(
      (n) =>
        n.props['data-testid'] === testId ||
        n.props.testId === testId ||
        n.props.id === testId,
    );
    assert.equal(
      matches.length,
      1,
      `Expected 1 element with testId "${testId}", got ${matches.length}`,
    );
    return matches[0];
  };

  const settle = async (turns = 6) => {
    for (let i = 0; i < turns; i++) {
      await nextTurn();
      render();
    }
  };

  const click = (testId) => {
    const node = findTestId(testId);
    assert.notEqual(node.props.disabled, true, `${testId} is disabled`);
    node.props.onClick();
    render();
  };

  const change = (testId, value) => {
    const node = findTestId(testId);
    assert.notEqual(node.props.disabled, true, `${testId} is disabled`);
    node.props.onChange({ target: { value, checked: value } });
    render();
  };

  const submit = (testId) => {
    const node = findTestId(testId);
    node.props.onSubmit({ preventDefault() {} });
    render();
  };

  const unmount = () => {
    for (const slot of slots) {
      if (slot?.kind === 'effect') slot.cleanup?.();
    }
    slots = [];
  };

  render();

  return {
    exports: mod.exports,
    render,
    settle,
    nodes,
    queryTestId,
    findTestId,
    click,
    change,
    submit,
    unmount,
    setProps(nextProps) {
      currentProps = { ...currentProps, ...nextProps };
      render();
    },
  };
}

function makeFinding(overrides = {}) {
  return {
    id: 'finding-1',
    runId: 'run-1',
    caseIds: [],
    kind: 'functional',
    status: 'confirmed',
    title: '第二条供应链预警的详情缺少可核对的漏洞标识',
    severity: 'medium',
    expected: '详情抽屉展示漏洞编号与名称',
    actual: '详情抽屉漏洞名称为空',
    expectedSource: 'user_spec',
    reproSteps: ['进入供应链预警列表', '点击第二条详情图标'],
    evidenceRefs: [],
    reproductionRef: null,
    triageDisposition: 'open',
    version: 1,
    ...overrides,
  };
}

function makeRow(finding, reviewState = 'needs_review') {
  return {
    finding,
    reviewState,
    occurrences: 1,
    firstSeenAt: '2026-12-04T20:00:00.000Z',
    lastSeenAt: '2026-12-04T21:00:00.000Z',
    lastSeenRunId: finding.runId,
    lastSeenRunTitle: '柔性与矩子集群只读冒烟',
  };
}

const commonFindingLabels = {
  findingStatusLabel: {
    suspected: '待复现',
    confirmed: '已确认',
    unconfirmed: '未复现',
    blocked: '复现受阻',
  },
  reviewStateLabel: {
    needs_review: '待审核',
    open: '未解决',
    fixed: '已修复',
    dismissed: '已驳回',
  },
  severityLabel: {
    critical: '严重',
    high: '高',
    medium: '中',
    low: '低',
    info: '提示',
  },
  triageLabel: {
    open: '待审核',
    accepted: '已确认是问题',
    duplicate: '重复',
    works_as_intended: '符合预期',
    cannot_reproduce: '无法复现',
    closed: '已关闭',
  },
  earlierLink: () => null,
  zentaoBadgeText: (issue) => `禅道 #${issue.id}`,
  zentaoStatusLabel: (s) => s ?? '',
};

test('LQA-01: isZentaoNotConfiguredError and formatZentaoSyncError classify 409 unconfigured vs VERSION_CONFLICT and map English errors to Chinese', () => {
  const pageHarness = mountComponent(
    '../src/pages/FindingsPage.tsx',
    'FindingsPage',
    {
      '../api/index.ts': { defaultApiClient: {} },
      '../state/AppContext.tsx': {
        useApp: () => ({
          currentProject: null,
          routeParams: {},
          setRoute() {},
        }),
      },
      '../components/layout/Page.tsx': { Page: 'Page' },
      '../components/ui/EmptyState.tsx': { EmptyState: 'EmptyState' },
      '../components/ui/Alert.tsx': { Alert: 'Alert' },
      '../components/ui/AppIcon.tsx': { AppIcon: 'AppIcon' },
      '../components/sessions/sessionMeta.ts': { relativeTime: () => '刚刚' },
      '../components/findings/FindingTriageQueue.tsx': {
        FindingTriageQueue: 'FindingTriageQueue',
      },
      '../components/session/findingLabels.ts': commonFindingLabels,
    },
  );
  const { isZentaoNotConfiguredError, formatZentaoSyncError } =
    pageHarness.exports;

  // 1) Backend loadCredentials unconfigured error (409 VALIDATION_ERROR)
  const unconfiguredErr = Object.assign(
    new Error('这个项目还没有启用禅道，或禅道地址、账号、密码、产品没有配全。'),
    { status: 409, code: 'VALIDATION_ERROR' },
  );
  assert.equal(isZentaoNotConfiguredError(unconfiguredErr), true);
  assert.equal(
    formatZentaoSyncError(unconfiguredErr),
    '这个项目还没有启用禅道，或禅道地址、账号、密码、产品没有配全。',
  );

  // 409 VALIDATION_ERROR with raw English code message still maps to Chinese
  const unconfiguredCodeOnly = Object.assign(new Error('VALIDATION_ERROR'), {
    status: 409,
    code: 'VALIDATION_ERROR',
  });
  assert.equal(isZentaoNotConfiguredError(unconfiguredCodeOnly), true);
  assert.match(formatZentaoSyncError(unconfiguredCodeOnly), /未启用禅道/);

  // 2) 409 VERSION_CONFLICT must NOT be classified as unconfigured and must show Chinese
  const versionConflictErr = Object.assign(new Error('VERSION_CONFLICT'), {
    status: 409,
    code: 'VERSION_CONFLICT',
  });
  assert.equal(isZentaoNotConfiguredError(versionConflictErr), false);
  assert.equal(
    formatZentaoSyncError(versionConflictErr),
    '同步禅道状态时发生版本冲突，请重试',
  );

  // Generic 409 CONFLICT / HTTP 409 Conflict
  const genericConflictErr = Object.assign(new Error('HTTP 409 Conflict'), {
    status: 409,
    code: 'CONFLICT',
  });
  assert.equal(isZentaoNotConfiguredError(genericConflictErr), false);
  assert.equal(
    formatZentaoSyncError(genericConflictErr),
    '同步禅道状态时发生版本冲突，请重试',
  );

  // Plain Error('VERSION_CONFLICT') without status
  assert.equal(
    isZentaoNotConfiguredError(new Error('VERSION_CONFLICT')),
    false,
  );
  assert.equal(
    formatZentaoSyncError(new Error('VERSION_CONFLICT')),
    '同步禅道状态时发生版本冲突，请重试',
  );

  // 3) 502 / 403 / 401 / 429 / network / empty / Chinese specific errors
  assert.equal(
    formatZentaoSyncError(
      Object.assign(new Error('HTTP 502 Bad Gateway'), {
        status: 502,
        code: 'SERVICE_UNAVAILABLE',
      }),
    ),
    '禅道服务暂时不可用，请稍后重试',
  );
  assert.equal(
    formatZentaoSyncError(
      Object.assign(new Error('FORBIDDEN'), { status: 403, code: 'FORBIDDEN' }),
    ),
    '禅道认证失败或当前账号无权限同步禅道状态，请检查配置后重试',
  );
  assert.equal(
    formatZentaoSyncError(new TypeError('Failed to fetch')),
    '网络连接异常，同步禅道状态失败，请稍后重试',
  );
  assert.equal(
    formatZentaoSyncError(new Error('')),
    '同步禅道状态失败，请稍后重试',
  );
  const chineseZentaoErr = Object.assign(
    new Error('禅道登录失败，请检查账号或密码是否正确。'),
    { status: 403, code: 'FORBIDDEN' },
  );
  assert.equal(isZentaoNotConfiguredError(chineseZentaoErr), false);
  assert.equal(
    formatZentaoSyncError(chineseZentaoErr),
    '禅道登录失败，请检查账号或密码是否正确。',
  );

  pageHarness.unmount();
});

test('LQA-01: FindingsPage preserves sync button on VERSION_CONFLICT / 502 with Chinese error, supports retry, and hides button only on unconfigured 409', async () => {
  const row = makeRow(makeFinding());
  const emptyCounts = { needs_review: 1, open: 0, fixed: 0, dismissed: 0 };
  let syncBehavior = () =>
    Promise.resolve({ checked: 2, updated: 0, failed: 0 });
  let listCalls = 0;

  const api = {
    getZentaoSettings: async () => ({
      projectId: 'proj-1',
      enabled: true,
      baseUrl: 'http://zentao.local',
      account: 'qa',
      hasPassword: true,
      productId: 1,
      moduleId: null,
      openedBuild: 'trunk',
      developerAccount: null,
      productOwnerAccount: null,
      version: 1,
    }),
    syncZentaoIssues: async () => syncBehavior(),
    listProjectFindings: async () => {
      listCalls += 1;
      return {
        items: [row],
        nextCursor: null,
        counts: emptyCounts,
      };
    },
  };

  const harness = mountComponent(
    '../src/pages/FindingsPage.tsx',
    'FindingsPage',
    {
      '../api/index.ts': { defaultApiClient: api },
      '../state/AppContext.tsx': {
        useApp: () => ({
          currentProject: { id: 'proj-1', name: '测试项目' },
          routeParams: {},
          setRoute() {},
        }),
      },
      '../components/layout/Page.tsx': { Page: 'Page' },
      '../components/ui/EmptyState.tsx': { EmptyState: 'EmptyState' },
      '../components/ui/Alert.tsx': { Alert: 'Alert' },
      '../components/ui/AppIcon.tsx': { AppIcon: 'AppIcon' },
      '../components/sessions/sessionMeta.ts': { relativeTime: () => '刚刚' },
      '../components/findings/FindingTriageQueue.tsx': {
        FindingTriageQueue: 'FindingTriageQueue',
      },
      '../components/session/findingLabels.ts': commonFindingLabels,
    },
  );
  await harness.settle();

  // Sync button is rendered initially
  assert.ok(harness.queryTestId('btn-sync-zentao'));

  // 1) Manual sync hits HTTP 409 VERSION_CONFLICT -> button MUST remain visible & retryable, Chinese error shown
  syncBehavior = async () => {
    throw Object.assign(new Error('VERSION_CONFLICT'), {
      status: 409,
      code: 'VERSION_CONFLICT',
    });
  };
  harness.click('btn-sync-zentao');
  await harness.settle();

  const conflictAlert = harness.findTestId('findings-error-alert');
  assert.equal(
    textContent(conflictAlert),
    '同步禅道状态时发生版本冲突，请重试',
  );
  assert.equal(textContent(conflictAlert).includes('VERSION_CONFLICT'), false);
  const btnAfterConflict = harness.findTestId('btn-sync-zentao');
  assert.equal(btnAfterConflict.props.disabled, false);

  // 2) Manual sync hits HTTP 502 -> button still remains visible & retryable
  syncBehavior = async () => {
    throw Object.assign(new Error('SERVICE_UNAVAILABLE'), {
      status: 502,
      code: 'SERVICE_UNAVAILABLE',
    });
  };
  harness.click('btn-sync-zentao');
  await harness.settle();
  assert.equal(
    textContent(harness.findTestId('findings-error-alert')),
    '禅道服务暂时不可用，请稍后重试',
  );
  assert.ok(harness.queryTestId('btn-sync-zentao'));

  // 3) Retry succeeds -> error cleared, sync notice shown, list refreshed, button kept
  const beforeSuccessCalls = listCalls;
  syncBehavior = async () => ({ checked: 3, updated: 1, failed: 0 });
  harness.click('btn-sync-zentao');
  await harness.settle();
  assert.equal(harness.queryTestId('findings-error-alert'), null);
  assert.equal(
    textContent(harness.findTestId('findings-zentao-sync-notice')),
    '检查 3 条，更新 1 条',
  );
  assert.ok(listCalls > beforeSuccessCalls);
  assert.ok(harness.queryTestId('btn-sync-zentao'));

  // 4) Manual sync hits 409 VALIDATION_ERROR (Zentao disabled/unconfigured) -> hides sync button
  syncBehavior = async () => {
    throw Object.assign(
      new Error(
        '这个项目还没有启用禅道，或禅道地址、账号、密码、产品没有配全。',
      ),
      { status: 409, code: 'VALIDATION_ERROR' },
    );
  };
  harness.click('btn-sync-zentao');
  await harness.settle();
  assert.equal(harness.queryTestId('btn-sync-zentao'), null);
  assert.equal(
    textContent(harness.findTestId('findings-error-alert')),
    '这个项目还没有启用禅道，或禅道地址、账号、密码、产品没有配全。',
  );

  harness.unmount();
});

test('LQA-01: FindingsPage mount-time silent auto-sync failure never hides btn-sync-zentao or renders an error banner', async () => {
  for (const mountError of [
    Object.assign(new Error('VERSION_CONFLICT'), {
      status: 409,
      code: 'VERSION_CONFLICT',
    }),
    Object.assign(
      new Error(
        '这个项目还没有启用禅道，或禅道地址、账号、密码、产品没有配全。',
      ),
      { status: 409, code: 'VALIDATION_ERROR' },
    ),
    new TypeError('Failed to fetch'),
  ]) {
    const api = {
      getZentaoSettings: async () => ({
        projectId: 'proj-silent',
        enabled: true,
        baseUrl: 'http://zentao.local',
        account: 'qa',
        hasPassword: true,
        productId: 1,
        moduleId: null,
        openedBuild: 'trunk',
        developerAccount: null,
        productOwnerAccount: null,
        version: 1,
      }),
      syncZentaoIssues: async () => {
        throw mountError;
      },
      listProjectFindings: async () => ({
        items: [],
        nextCursor: null,
        counts: { needs_review: 0, open: 0, fixed: 0, dismissed: 0 },
      }),
    };

    const harness = mountComponent(
      '../src/pages/FindingsPage.tsx',
      'FindingsPage',
      {
        '../api/index.ts': { defaultApiClient: api },
        '../state/AppContext.tsx': {
          useApp: () => ({
            currentProject: { id: 'proj-silent', name: '静默同步测试项目' },
            routeParams: {},
            setRoute() {},
          }),
        },
        '../components/layout/Page.tsx': { Page: 'Page' },
        '../components/ui/EmptyState.tsx': { EmptyState: 'EmptyState' },
        '../components/ui/Alert.tsx': { Alert: 'Alert' },
        '../components/ui/AppIcon.tsx': { AppIcon: 'AppIcon' },
        '../components/sessions/sessionMeta.ts': { relativeTime: () => '刚刚' },
        '../components/findings/FindingTriageQueue.tsx': {
          FindingTriageQueue: 'FindingTriageQueue',
        },
        '../components/session/findingLabels.ts': commonFindingLabels,
      },
    );
    await harness.settle();

    assert.equal(harness.queryTestId('findings-error-alert'), null);
    assert.ok(
      harness.queryTestId('btn-sync-zentao'),
      'Sync button must stay visible when silent mount sync fails',
    );
    harness.unmount();
  }
});

test('LQA-11: FindingTriageQueue supports D shortcut & button, duplicate target selection, preview+commit, Z undo, and updated SHORTCUT_ITEMS', async () => {
  const windowStub = createWindowStub();
  const f1 = makeFinding({
    id: 'f-dup-candidate',
    title: '二次发现：供应链预警详情缺少漏洞名称',
    version: 1,
  });
  const f2 = makeFinding({
    id: 'f-queue-peer',
    title: '同队列另一条待审问题',
    version: 1,
  });
  const fOpenRetained = makeFinding({
    id: 'f-open-retained',
    title: '供应链预警详情缺少可核对的漏洞标识',
    triageDisposition: 'accepted',
    version: 2,
  });

  const findingsById = new Map([
    [f1.id, f1],
    [f2.id, f2],
    [fOpenRetained.id, fOpenRetained],
  ]);

  const previewCalls = [];
  const commitCalls = [];
  let queueRows = [makeRow(f1, 'needs_review'), makeRow(f2, 'needs_review')];

  const api = {
    listProjectFindings: async (_projectId, query) => {
      if (query?.state === 'all') {
        return {
          items: [
            makeRow(findingsById.get(f1.id), 'needs_review'),
            makeRow(findingsById.get(f2.id), 'needs_review'),
            makeRow(findingsById.get(fOpenRetained.id), 'open'),
          ],
          nextCursor: null,
          counts: { needs_review: 2, open: 1, fixed: 0, dismissed: 0 },
        };
      }
      return {
        items: queueRows,
        nextCursor: null,
        counts: {
          needs_review: queueRows.length,
          open: 1,
          fixed: 0,
          dismissed: 2 - queueRows.length,
        },
      };
    },
    previewTriage: async (...args) => {
      const [id, disposition, reason, expectedVersion] = args;
      previewCalls.push({
        id,
        disposition,
        reason,
        expectedVersion,
        argCount: args.length,
      });
      return {
        findingId: id,
        expectedVersion,
        disposition,
        reason,
        confirmationToken: `tok_${previewCalls.length}`,
        expiresAt: '2026-12-05T00:00:00.000Z',
      };
    },
    commitTriage: async (id, input) => {
      commitCalls.push({ id, input });
      const prev = findingsById.get(id);
      const updated = {
        ...prev,
        version: input.expectedVersion + 1,
        triageDisposition: input.disposition,
      };
      findingsById.set(id, updated);
      if (input.disposition === 'open') {
        queueRows = [
          makeRow(updated, 'needs_review'),
          ...queueRows.filter((r) => r.finding.id !== id),
        ];
      } else {
        queueRows = queueRows.filter((r) => r.finding.id !== id);
      }
      return updated;
    },
    getFinding: async (id) => findingsById.get(id),
    downloadArtifact: async () => ({ size: 0, type: '' }),
  };

  let currentPage = {
    items: queueRows,
    nextCursor: null,
    counts: { needs_review: 2, open: 1, fixed: 0, dismissed: 0 },
  };

  const harness = mountComponent(
    '../src/components/findings/FindingTriageQueue.tsx',
    'FindingTriageQueue',
    {
      '../../api/index.ts': { defaultApiClient: api },
      '../../state/AppContext.tsx': {
        useApp: () => ({
          currentProject: { id: 'proj-queue' },
          setRoute() {},
        }),
      },
      '../ui/Alert.tsx': { Alert: 'Alert' },
      '../ui/AppIcon.tsx': { AppIcon: 'AppIcon' },
      '../ui/Badge.tsx': { StatusBadge: 'StatusBadge' },
      '../ui/EmptyState.tsx': { EmptyState: 'EmptyState' },
      '../ui/Modal.tsx': { Modal: 'Modal' },
      '../ui/Section.tsx': { Section: 'Section' },
      './ZentaoBugModal.tsx': { ZentaoBugModal: 'ZentaoBugModal' },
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
      '../session/findingLabels.ts': commonFindingLabels,
      '../sessions/sessionMeta.ts': { relativeTime: () => '刚刚' },
    },
    {
      state: 'needs_review',
      page: currentPage,
      zentaoEnabled: false,
      loadingMore: false,
      onLoadMore() {},
      onRefreshList: async () => {
        currentPage = await api.listProjectFindings('proj-queue', {
          state: 'needs_review',
        });
        harness.setProps({ page: currentPage });
        return currentPage;
      },
      onFindingMutated() {},
    },
    { window: windowStub },
  );
  await harness.settle();

  // 1) Verify SHORTCUT_ITEMS, top bar, quick button, and removal of old go-detail excuse
  const { SHORTCUT_ITEMS, formatDuplicateReason } = harness.exports;
  const dShortcut = SHORTCUT_ITEMS.find((item) => item.keys === 'D');
  assert.ok(dShortcut, 'SHORTCUT_ITEMS must include D');
  assert.match(dShortcut.description, /重复/);
  assert.equal(
    dShortcut.description.includes('关联'),
    false,
    'D shortcut description must not claim target linking',
  );
  assert.match(
    textContent(harness.findTestId('queue-shortcuts-bar')),
    /D.*标为重复/,
  );
  assert.equal(
    textContent(harness.findTestId('btn-queue-triage-duplicate')),
    '标为重复 (D)',
  );
  assert.equal(harness.queryTestId('queue-duplicate-hint'), null);
  assert.equal(harness.queryTestId('queue-duplicate-hide-hint'), null);

  // Non-duplicate disposition ('a') must not show duplicate hide hint
  windowStub.dispatchKey('a');
  harness.render();
  assert.equal(harness.queryTestId('queue-duplicate-hide-hint'), null);
  windowStub.dispatchKey('Escape');
  harness.render();
  assert.equal(harness.queryTestId('queue-reason-bar'), null);

  // 2) Open shortcuts modal via '?' and verify D shortcut is rendered in modal
  windowStub.dispatchKey('?');
  harness.render();
  assert.match(
    textContent(harness.findTestId('queue-shortcuts-list')),
    /D.*标为重复/,
  );
  windowStub.dispatchKey('?');
  harness.render();
  assert.equal(harness.queryTestId('queue-shortcuts-modal'), null);

  // 3) Press 'd' to open duplicate reason bar & load project-wide candidates
  const handledD = windowStub.dispatchKey('d');
  assert.equal(handledD, true);
  await harness.settle();

  const reasonBar = harness.findTestId('queue-reason-bar');
  assert.match(textContent(reasonBar), /判定：标为重复/);
  assert.equal(
    textContent(reasonBar).includes('关联重复目标'),
    false,
    'Duplicate reason bar must not claim target association',
  );
  const hideHint = harness.findTestId('queue-duplicate-hide-hint');
  assert.equal(hideHint.props.tone, 'warning');
  assert.match(textContent(hideHint), /标为重复后，这条问题会从各个列表中隐藏/);
  const targetPicker = harness.findTestId('queue-duplicate-target-picker');
  assert.match(textContent(targetPicker), /重复说明（可选，写入理由）/);
  assert.equal(textContent(targetPicker).includes('关联重复目标'), false);
  assert.equal(
    harness.findTestId('queue-reason-input').props.value,
    '重复问题',
  );

  const targetSelect = harness.findTestId('queue-duplicate-target-select');
  const selectText = textContent(targetSelect);
  assert.match(selectText, /仅写入理由文本/);
  // Both in-queue peer (f2) and cross-tab open finding (fOpenRetained) are selectable; self (f1) is excluded
  assert.match(selectText, /f-queue-peer/);
  assert.match(selectText, /f-open-retained/);
  assert.equal(selectText.includes('f-dup-candidate'), false);

  // 4) Select cross-tab target finding -> auto-populates duplicate reason string only
  harness.change('queue-duplicate-target-select', fOpenRetained.id);
  const expectedReason = formatDuplicateReason(fOpenRetained);
  assert.equal(
    expectedReason,
    '与「供应链预警详情缺少可核对的漏洞标识」(#f-open-retained) 重复',
  );
  assert.equal(
    harness.findTestId('queue-reason-input').props.value,
    expectedReason,
  );

  // 5) Submit duplicate triage -> previewTriage + commitTriage('duplicate') with reason string only (no extra payload fields)
  harness.submit('queue-reason-bar');
  await harness.settle();

  assert.equal(previewCalls.length, 1);
  assert.deepEqual(previewCalls[0], {
    id: f1.id,
    disposition: 'duplicate',
    reason: expectedReason,
    expectedVersion: 1,
    argCount: 4,
  });
  assert.equal(commitCalls.length, 1);
  assert.deepEqual(Object.keys(commitCalls[0].input).sort(), [
    'confirmationToken',
    'disposition',
    'expectedVersion',
    'reason',
  ]);
  assert.deepEqual(commitCalls[0], {
    id: f1.id,
    input: {
      expectedVersion: 1,
      confirmationToken: 'tok_1',
      disposition: 'duplicate',
      reason: expectedReason,
    },
  });
  assert.match(
    textContent(harness.findTestId('queue-action-notice')),
    /判定为「重复」/,
  );
  assert.equal(harness.findTestId('btn-queue-undo').props.disabled, false);

  // 6) Press 'z' to undo duplicate triage -> reverts back to 'open'
  const handledZ = windowStub.dispatchKey('z');
  assert.equal(handledZ, true);
  await harness.settle();

  assert.equal(commitCalls.length, 2);
  assert.equal(commitCalls[1].id, f1.id);
  assert.equal(commitCalls[1].input.disposition, 'open');
  assert.equal(commitCalls[1].input.reason, '撤销上一次判定');
  assert.equal(findingsById.get(f1.id).triageDisposition, 'open');
  assert.match(
    textContent(harness.findTestId('queue-action-notice')),
    /已撤销.*恢复为「待审核」/,
  );
  assert.equal(harness.findTestId('btn-queue-undo').props.disabled, true);

  harness.unmount();
  assert.equal(windowStub.listenerCount('keydown'), 0);
});

test('LQA-11: TriageModal preview alert distinguishes detail re-review from queue-only Z undo', async () => {
  const finding = makeFinding({ id: 'f-modal-1', version: 2 });
  const api = {
    previewTriage: async (id, disposition, reason, expectedVersion) => ({
      findingId: id,
      expectedVersion,
      disposition,
      reason,
      confirmationToken: 'tok_modal_preview',
      expiresAt: '2026-12-05T01:00:00.000Z',
    }),
    commitTriage: async () => ({
      ...finding,
      version: 3,
      triageDisposition: 'duplicate',
    }),
  };

  const harness = mountComponent(
    '../src/components/workbench/TriageModal.tsx',
    'TriageModal',
    {
      '../../api/index.ts': { defaultApiClient: api },
      '../../state/AppContext.tsx': { useApp: () => ({ setRoute() {} }) },
      '../ui/Modal.tsx': { Modal: 'Modal' },
      '../ui/Field.tsx': { Field: 'Field' },
      '../ui/Alert.tsx': { Alert: 'Alert' },
      '../ui/AppIcon.tsx': { AppIcon: 'AppIcon' },
    },
    {
      finding,
      isOpen: true,
      onClose() {},
      onSuccess() {},
    },
  );
  await harness.settle();

  harness.change('triage-disposition-select', 'duplicate');
  harness.change('triage-reason-textarea', '与已有缺陷 #1 重复');
  harness.submit('triage-form');
  await harness.settle();

  const commitNotice = harness.findTestId('triage-commit-notice');
  const noticeText = textContent(commitNotice);
  assert.equal(
    noticeText,
    '确认提交后会写入权威审计日志并更新问题状态。如判错，可再次审查改回；在审核队列中提交的判定可按 Z 撤销。',
  );
  assert.match(
    noticeText,
    /如判错，可再次审查改回；在审核队列中提交的判定可按 Z 撤销。/,
  );
  assert.equal(
    noticeText.includes('不可撤回'),
    false,
    'TriageModal must not claim triage submission is irreversible',
  );
  assert.equal(
    noticeText.includes('可在审核队列按 Z 撤销最近的判定'),
    false,
    'TriageModal must not mislead users that detail-page modal submissions can be undone via Z in queue',
  );
  assert.equal(noticeText.includes('如需调整，可在审核队列按 Z'), false);

  harness.unmount();
});

test('LQA-11: FindingsPage switching to queue mode preserves current ReviewState filter and FindingTriageQueue renders natural state labels', async () => {
  const requestedStates = [];
  const fixedFinding = makeFinding({
    id: 'f-fixed-1',
    title: '已修复的历史问题',
    triageDisposition: 'closed',
  });

  const api = {
    getZentaoSettings: async () => ({
      projectId: 'proj-filter',
      enabled: false,
      baseUrl: null,
      account: null,
      hasPassword: false,
      productId: null,
      moduleId: null,
      openedBuild: 'trunk',
      developerAccount: null,
      productOwnerAccount: null,
      version: 0,
    }),
    listProjectFindings: async (_projectId, query) => {
      requestedStates.push(query?.state);
      return {
        items: query?.state === 'fixed' ? [makeRow(fixedFinding, 'fixed')] : [],
        nextCursor: null,
        counts: { needs_review: 2, open: 3, fixed: 1, dismissed: 0 },
      };
    },
  };

  const harness = mountComponent(
    '../src/pages/FindingsPage.tsx',
    'FindingsPage',
    {
      '../api/index.ts': { defaultApiClient: api },
      '../state/AppContext.tsx': {
        useApp: () => ({
          currentProject: { id: 'proj-filter', name: '筛选保留项目' },
          routeParams: {},
          setRoute() {},
        }),
      },
      '../components/layout/Page.tsx': { Page: 'Page' },
      '../components/ui/EmptyState.tsx': { EmptyState: 'EmptyState' },
      '../components/ui/Alert.tsx': { Alert: 'Alert' },
      '../components/ui/AppIcon.tsx': { AppIcon: 'AppIcon' },
      '../components/sessions/sessionMeta.ts': { relativeTime: () => '刚刚' },
      '../components/findings/FindingTriageQueue.tsx': {
        FindingTriageQueue: 'FindingTriageQueue',
      },
      '../components/session/findingLabels.ts': commonFindingLabels,
    },
  );
  await harness.settle();
  assert.deepEqual(requestedStates, ['needs_review']);

  // Select 'fixed' ('已修复') filter in list mode
  harness.click('findings-filter-fixed');
  await harness.settle();
  assert.deepEqual(requestedStates, ['needs_review', 'fixed']);
  assert.equal(
    harness.findTestId('findings-filter-fixed').props['aria-selected'],
    true,
  );

  // Switch to '审核队列' -> must preserve state === 'fixed' without resetting to 'needs_review'
  harness.click('findings-mode-queue');
  await harness.settle();
  assert.equal(
    harness.findTestId('findings-filter-fixed').props['aria-selected'],
    true,
  );
  assert.equal(
    harness.findTestId('findings-filter-needs_review').props['aria-selected'],
    false,
  );
  assert.deepEqual(
    requestedStates,
    ['needs_review', 'fixed'],
    'Switching into queue mode must not re-query needs_review',
  );
  const queueNode = harness
    .nodes()
    .find((n) => n.type === 'FindingTriageQueue');
  assert.ok(queueNode);
  assert.equal(queueNode.props.state, 'fixed');

  harness.unmount();

  // Verify single-item queue shows no-candidates hint on D and cancels cleanly on Escape
  const singleWindowStub = createWindowStub();
  const singleFinding = makeFinding({ id: 'f-only-one', title: '唯一问题' });
  const singleQueueHarness = mountComponent(
    '../src/components/findings/FindingTriageQueue.tsx',
    'FindingTriageQueue',
    {
      '../../api/index.ts': { defaultApiClient: {} },
      '../../state/AppContext.tsx': { useApp: () => ({ setRoute() {} }) },
      '../ui/Alert.tsx': { Alert: 'Alert' },
      '../ui/AppIcon.tsx': { AppIcon: 'AppIcon' },
      '../ui/Badge.tsx': { StatusBadge: 'StatusBadge' },
      '../ui/EmptyState.tsx': { EmptyState: 'EmptyState' },
      '../ui/Modal.tsx': { Modal: 'Modal' },
      '../ui/Section.tsx': { Section: 'Section' },
      './ZentaoBugModal.tsx': { ZentaoBugModal: 'ZentaoBugModal' },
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
      '../session/findingLabels.ts': commonFindingLabels,
      '../sessions/sessionMeta.ts': { relativeTime: () => '刚刚' },
    },
    {
      state: 'open',
      page: {
        items: [makeRow(singleFinding, 'open')],
        nextCursor: null,
        counts: { needs_review: 0, open: 1, fixed: 0, dismissed: 0 },
      },
      zentaoEnabled: false,
      loadingMore: false,
      onLoadMore() {},
      onRefreshList: async () => null,
      onFindingMutated() {},
    },
    { window: singleWindowStub },
  );
  assert.match(
    textContent(singleQueueHarness.findTestId('queue-left-pane')),
    /未解决队列/,
  );
  singleQueueHarness.click('btn-queue-triage-duplicate');
  assert.ok(singleQueueHarness.queryTestId('queue-duplicate-no-candidates'));
  assert.match(
    textContent(singleQueueHarness.findTestId('queue-duplicate-hide-hint')),
    /标为重复后，这条问题会从各个列表中隐藏/,
  );
  assert.match(
    textContent(singleQueueHarness.findTestId('queue-duplicate-target-picker')),
    /重复说明（可选，写入理由）/,
  );
  assert.equal(
    textContent(
      singleQueueHarness.findTestId('queue-duplicate-target-picker'),
    ).includes('关联重复目标'),
    false,
  );
  singleWindowStub.dispatchKey('Escape');
  singleQueueHarness.render();
  assert.equal(singleQueueHarness.queryTestId('queue-reason-bar'), null);
  singleQueueHarness.unmount();

  // Also verify FindingTriageQueue empty state description for non-needs_review state
  const windowStub = createWindowStub();
  const emptyQueueHarness = mountComponent(
    '../src/components/findings/FindingTriageQueue.tsx',
    'FindingTriageQueue',
    {
      '../../api/index.ts': { defaultApiClient: {} },
      '../../state/AppContext.tsx': { useApp: () => ({ setRoute() {} }) },
      '../ui/Alert.tsx': { Alert: 'Alert' },
      '../ui/AppIcon.tsx': { AppIcon: 'AppIcon' },
      '../ui/Badge.tsx': { StatusBadge: 'StatusBadge' },
      '../ui/EmptyState.tsx': { EmptyState: 'EmptyState' },
      '../ui/Modal.tsx': { Modal: 'Modal' },
      '../ui/Section.tsx': { Section: 'Section' },
      './ZentaoBugModal.tsx': { ZentaoBugModal: 'ZentaoBugModal' },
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
      '../session/findingLabels.ts': commonFindingLabels,
      '../sessions/sessionMeta.ts': { relativeTime: () => '刚刚' },
    },
    {
      state: 'dismissed',
      page: {
        items: [],
        nextCursor: null,
        counts: { needs_review: 0, open: 0, fixed: 0, dismissed: 0 },
      },
      zentaoEnabled: false,
      loadingMore: false,
      onLoadMore() {},
      onRefreshList: async () => null,
      onFindingMutated() {},
    },
    { window: windowStub },
  );
  const emptyNode = emptyQueueHarness
    .nodes()
    .find((n) => n.type === 'EmptyState');
  assert.ok(emptyNode);
  assert.equal(emptyNode.props.title, '没有已驳回的问题');
  assert.match(emptyNode.props.description, /当前筛选分类下暂无问题/);
  emptyQueueHarness.unmount();
});
