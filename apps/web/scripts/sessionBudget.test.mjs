// Offline verification: a new session must not override the server's session
// budget defaults. The real ProjectHomePage submit handler runs against a
// stubbed API client; no browser, no network, no database.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { SESSION_BUDGET_DEFAULTS } from '../src/pages/sessionBudgetDefaults.ts';
import * as runWaitingModule from '../src/components/sessions/runWaiting.ts';

const require = createRequire(new URL('../package.json', import.meta.url));
const { transformSync } = createRequire(require.resolve('vite'))('esbuild');

/** Evaluate the real TSX with inert UI wrappers and deterministic hooks. */
const componentHarness = (path, exportName, imports, props = {}) => {
  const hooks = [];
  const effects = [];
  let cursor = 0;
  let root;
  const useState = (initial) => {
    const index = cursor++;
    if (!(index in hooks))
      hooks[index] = typeof initial === 'function' ? initial() : initial;
    return [
      hooks[index],
      (value) => {
        hooks[index] =
          typeof value === 'function' ? value(hooks[index]) : value;
      },
    ];
  };
  const React = {
    Fragment: 'Fragment',
    createElement: (type, attributes, ...children) => ({
      type,
      props: { ...attributes, children },
    }),
    useState,
    useRef: (value) => ({ current: value }),
    // Effects are collected, and run only when a test calls runEffects().
    useEffect: (effect) => {
      effects.push(effect);
    },
  };
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const compiled = transformSync(source, { loader: 'tsx', format: 'cjs' }).code;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(
    (specifier) => {
      if (specifier === 'react') return React;
      if (!(specifier in imports))
        throw new Error(`Unexpected import: ${specifier}`);
      return imports[specifier];
    },
    module,
    module.exports,
  );
  const render = () => {
    cursor = 0;
    root = module.exports[exportName](props);
    return root;
  };
  const nodes = () => {
    const result = [];
    const walk = (node) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object' || !('type' in node)) return;
      result.push(node);
      walk(node.props.children);
    };
    walk(root);
    return result;
  };
  render();
  const runEffects = () => effects.splice(0).forEach((effect) => effect());
  return { render, nodes, runEffects };
};

const createdRuns = [];
const stubClient = {
  listEnvironments: async () => ({ items: [], nextCursor: null }),
  listAuthProfiles: async () => ({ items: [], nextCursor: null }),
  listProjectModels: async () => ({ items: [], nextCursor: null }),
  createRun: async (input) => {
    createdRuns.push(input);
    return { id: 'run_offline_1', version: 1 };
  },
};

const homeHarness = (contextOverrides = {}) => {
  const setRouteCalls = [];
  const imports = {
    '../api/index.ts': { defaultApiClient: stubClient },
    '../state/AppContext.tsx': {
      useApp: () => ({
        currentProject: { id: 'proj-1', status: 'active' },
        currentUser: { id: 'u1', globalRole: 'admin' },
        isMock: true,
        setRoute: (...args) => setRouteCalls.push(args),
        ...contextOverrides,
      }),
    },
    '../components/ui/AppIcon.tsx': { AppIcon: 'AppIcon' },
    '../components/layout/CreateProjectDialog.tsx': {
      CreateProjectDialog: 'CreateProjectDialog',
    },
    '../components/layout/Page.tsx': { Page: 'Page' },
    '../components/ui/Popover.tsx': { Popover: 'Popover' },
    '../components/ui/Alert.tsx': { Alert: 'Alert' },
    '../components/models/ProjectModelPicker.tsx': {
      ProjectModelPicker: 'ProjectModelPicker',
    },
    '../components/sessions/runWaiting.ts': runWaitingModule,
    './sessionBudgetDefaults.ts': { SESSION_BUDGET_DEFAULTS },
  };
  return Object.assign(
    componentHarness(
      '../src/pages/ProjectHomePage.tsx',
      'ProjectHomePage',
      imports,
    ),
    { setRouteCalls },
  );
};

const textarea = (harness) =>
  harness.nodes().find((node) => node.type === 'textarea');
const startForm = (harness) =>
  harness.nodes().find((node) => node.type === 'form');

test('editable session defaults mirror the server session defaults', () => {
  assert.equal(SESSION_BUDGET_DEFAULTS.maxActiveSeconds, 28800);
  assert.equal(SESSION_BUDGET_DEFAULTS.maxCases, 150);
  assert.equal(SESSION_BUDGET_DEFAULTS.maxPages, 50);
  assert.equal(SESSION_BUDGET_DEFAULTS.maxDepth, 2);
  assert.equal(SESSION_BUDGET_DEFAULTS.maxActions, 6000);
  assert.equal(SESSION_BUDGET_DEFAULTS.maxActionsPerCase, 30);
  assert.equal(SESSION_BUDGET_DEFAULTS.concurrency, 8);
});

test('defaults stay within the contract ceilings shown in the inputs', async () => {
  const harness = homeHarness();
  const secondsInput = harness
    .nodes()
    .find((node) => node.props.max === 86400 && node.props.type === 'number');
  assert.ok(secondsInput, 'maxActiveSeconds input with max=86400');
  assert.ok(secondsInput.props.max >= SESSION_BUDGET_DEFAULTS.maxActiveSeconds);
  const perCaseInput = harness
    .nodes()
    .find(
      (node) =>
        node.props.max === 100 &&
        node.props.min === 1 &&
        node.props.type === 'number',
    );
  assert.ok(perCaseInput, 'maxActionsPerCase input with max=100');
  assert.ok(
    perCaseInput.props.max >= SESSION_BUDGET_DEFAULTS.maxActionsPerCase,
  );
});

test('new session sends only user-editable budget fields with the 8h default', async () => {
  const harness = homeHarness();
  textarea(harness).props.onChange({
    target: { value: '测试 https://demo.example.com/checkout 的下单流程' },
  });
  harness.render();
  startForm(harness).props.onSubmit({ preventDefault() {} });
  await nextTurn();
  harness.render();

  assert.equal(createdRuns.length, 1);
  const budget = createdRuns[0].budgetOverrides ?? {};
  assert.deepEqual(Object.keys(budget).sort(), [
    'concurrency',
    'maxActions',
    'maxActionsPerCase',
    'maxActiveSeconds',
    'maxCases',
    'maxDepth',
    'maxPages',
  ]);
  assert.equal(budget.maxActiveSeconds, 28800);
  assert.equal(budget.maxActions, 6000);
  assert.equal(budget.maxActionsPerCase, 30);
});

test('non-editable limits never reach the create request', async () => {
  const harness = homeHarness();
  textarea(harness).props.onChange({
    target: { value: '重现 https://demo.example.com/login 的问题' },
  });
  harness.render();
  startForm(harness).props.onSubmit({ preventDefault() {} });
  await nextTurn();
  const payload = JSON.stringify(createdRuns.at(-1));
  for (const forbidden of [
    'maxModelCalls',
    'maxReproductions',
    'maxTotalTokens',
  ])
    assert.ok(!payload.includes(forbidden), `${forbidden} must not be sent`);
});

test('user-edited values are still sent as overrides', async () => {
  const harness = homeHarness();
  const secondsInput = harness
    .nodes()
    .find((node) => node.props.max === 86400 && node.props.type === 'number');
  secondsInput.props.onChange({ target: { value: '3600' } });
  harness.render();
  textarea(harness).props.onChange({
    target: { value: '测试 https://demo.example.com 的搜索' },
  });
  harness.render();
  startForm(harness).props.onSubmit({ preventDefault() {} });
  await nextTurn();
  assert.equal(createdRuns.at(-1).budgetOverrides.maxActiveSeconds, 3600);
});

test('business writes are on by default once a test environment is selected', async () => {
  const listEnvironments = stubClient.listEnvironments;
  stubClient.listEnvironments = async () => ({
    items: [
      {
        id: 'env-1',
        name: '灰度环境',
        baseUrl: 'https://gray.example.test/',
        defaultAuthProfileId: null,
      },
    ],
    nextCursor: null,
  });
  try {
    const harness = homeHarness();
    harness.runEffects();
    for (let i = 0; i < 5; i++) await nextTurn();
    harness.render();
    const visible = harness
      .nodes()
      .find(
        (node) => node.props['data-testid'] === 'allow-business-writes-visible',
      );
    assert.equal(visible.props.checked, true);
    textarea(harness).props.onChange({ target: { value: '测试下单流程' } });
    harness.render();
    startForm(harness).props.onSubmit({ preventDefault() {} });
    await nextTurn();
    const run = createdRuns.at(-1);
    assert.equal(run.environmentId, 'env-1');
    assert.equal(run.actionPolicy, 'approved_workflows');
  } finally {
    stubClient.listEnvironments = listEnvironments;
  }
});

test('without a test environment a session stays read-only and still starts', async () => {
  const harness = homeHarness();
  const before = createdRuns.length;
  textarea(harness).props.onChange({
    target: { value: '测试 https://demo.example.com/ 的首页' },
  });
  harness.render();
  startForm(harness).props.onSubmit({ preventDefault() {} });
  await nextTurn();
  assert.equal(createdRuns.length, before + 1);
  assert.equal(createdRuns.at(-1).actionPolicy, 'non_submitting');
  assert.equal(createdRuns.at(-1).environmentId, undefined);
});
