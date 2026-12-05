import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createDetailHarness,
  flushAsync,
  makeFinding,
} from './findingRetestFixtures.mjs';

const findingA = makeFinding({ id: 'finding-a', runId: 'source-run-a' });
const findingB = makeFinding({ id: 'finding-b', runId: 'source-run-b' });
const projectA = 'source-project-a';
const projectB = 'source-project-b';
const selectedProject = { id: 'selected-project' };
const routeFor = (finding) => ({
  findingId: finding.id,
  runId: 'stale-route-run',
  from: 'findings',
});
const model = (id, status = 'ready') => ({
  id,
  name: id,
  status,
  dataBoundary: 'internal',
});
const modelPage = (...items) => ({ items, nextCursor: null });

const detail = (overrides) =>
  createDetailHarness({
    initialFinding: findingA,
    initialRouteParams: routeFor(findingA),
    currentProject: selectedProject,
    onGetFinding: async (id) => (id === findingA.id ? findingA : findingB),
    onGetRun: async (id) => ({ id, projectId: projectA }),
    onListFindingRetests: async () => ({ items: [] }),
    onRetestFinding: async () => ({ id: 'retest-run', status: 'completed' }),
    ...overrides,
  });

const picker = (view) => view.findByTestId('select-retest-model-profile');
const modelIds = (view) =>
  picker(view)
    .props.children.flat()
    .map((option) => option.props.value);
const modelButton = (view) => view.findByTestId('btn-retest-with-model');

async function renderFinding(view) {
  view.render();
  await flushAsync(1);
  view.render();
  await flushAsync(1);
  view.render();
}

test('the picker uses the finding source run project, not the active project or route run', async (t) => {
  const view = detail({
    onListProjectModels: async (id) =>
      id === projectA
        ? modelPage(model('source-model'), model('disabled-model', 'disabled'))
        : modelPage(model('other-project-model')),
  });
  t.after(view.unmount);
  await renderFinding(view);

  assert.deepEqual(view.apiCalls.getRun, [findingA.runId]);
  assert.deepEqual(view.apiCalls.listProjectModels, [
    [projectA, { limit: 100 }],
  ]);
  assert.deepEqual(modelIds(view), ['', 'source-model']);
  assert.equal(view.textOf(picker(view).props.children[0]), '沿用原会话模型');
  assert.equal(modelButton(view).props.disabled, true);

  picker(view).props.onChange({ target: { value: 'source-model' } });
  view.render();
  assert.equal(modelButton(view).props.disabled, false);
  modelButton(view).props.onClick();
  await flushAsync(1);
  assert.deepEqual(view.apiCalls.retestFinding, [
    [findingA.id, 'source-model'],
  ]);
});

test('an uppercase UUID deep link keeps both retest actions for the canonical finding', async (t) => {
  const finding = { ...findingA, id: 'abcdefab-cdef-4abc-8abc-abcdefabcdef' };
  const view = detail({
    initialFinding: finding,
    initialRouteParams: {
      ...routeFor(finding),
      findingId: finding.id.toUpperCase(),
    },
    onGetFinding: async () => finding,
    onListProjectModels: async () => modelPage(model('source-model')),
  });
  t.after(view.unmount);
  await renderFinding(view);

  assert.deepEqual(view.apiCalls.getRun, [finding.runId]);
  assert.deepEqual(modelIds(view), ['', 'source-model']);
  const originalRetest = view.findByTestId('btn-retest-finding');
  assert.equal(originalRetest.props.disabled, false);
  originalRetest.props.onClick();
  await flushAsync(1);
  view.render();
  picker(view).props.onChange({ target: { value: 'source-model' } });
  view.render();
  assert.equal(modelButton(view).props.disabled, false);
  modelButton(view).props.onClick();
  await flushAsync(1);
  assert.deepEqual(view.apiCalls.retestFinding, [
    [finding.id, undefined],
    [finding.id, 'source-model'],
  ]);
});

test('switching findings clears options and selection immediately, even for a shared source run', async (t) => {
  const nextModels = Promise.withResolvers();
  let listCalls = 0;
  const fixture = detail({
    onListProjectModels: async () =>
      ++listCalls === 1 ? modelPage(model('shared-model')) : nextModels.promise,
  });
  const props = {
    findingId: findingA.id,
    sourceRunId: findingA.runId,
    items: [],
    onRetest: async () => null,
  };
  const view = fixture.mount(
    fixture.retestsModule.FindingRetestsSection,
    props,
  );
  t.after(view.unmount);
  view.render();
  await flushAsync(1);
  view.render();
  picker(view).props.onChange({ target: { value: 'shared-model' } });
  view.render();
  assert.equal(modelButton(view).props.disabled, false);

  view.render({ ...props, findingId: findingB.id });
  assert.deepEqual(modelIds(view), ['']);
  assert.equal(picker(view).props.value, '');
  assert.equal(picker(view).props.disabled, true);
  assert.equal(modelButton(view).props.disabled, true);

  nextModels.resolve(modelPage(model('shared-model')));
  await flushAsync(1);
  view.render();
  assert.deepEqual(modelIds(view), ['', 'shared-model']);
  assert.equal(picker(view).props.value, '');
  assert.equal(modelButton(view).props.disabled, true);
});

test('late model and run replies from abandoned routes cannot affect a reopened finding', async (t) => {
  const staleModels = Promise.withResolvers();
  const staleRun = Promise.withResolvers();
  let listCalls = 0;
  const view = detail({
    onGetRun: async (id) =>
      id === findingB.runId ? staleRun.promise : { id, projectId: projectA },
    onListProjectModels: async () =>
      ++listCalls === 1 ? staleModels.promise : modelPage(model('fresh-model')),
  });
  t.after(view.unmount);
  await renderFinding(view);
  assert.equal(picker(view).props.disabled, true);
  assert.equal(view.findByTestId('btn-retest-finding').props.disabled, false);

  view.setRouteParams(routeFor(findingB));
  view.render();
  assert.equal(view.queryByTestId('select-retest-model-profile'), null);
  await renderFinding(view);
  assert.equal(picker(view).props.disabled, true);

  view.setRouteParams(routeFor(findingA));
  await renderFinding(view);
  assert.deepEqual(modelIds(view), ['', 'fresh-model']);

  staleRun.resolve({ id: findingB.runId, projectId: projectB });
  staleModels.resolve(modelPage(model('stale-model')));
  await flushAsync(1);
  view.render();
  assert.deepEqual(view.apiCalls.getRun, [
    findingA.runId,
    findingB.runId,
    findingA.runId,
  ]);
  assert.deepEqual(view.apiCalls.listProjectModels, [
    [projectA, { limit: 100 }],
    [projectA, { limit: 100 }],
  ]);
  assert.deepEqual(modelIds(view), ['', 'fresh-model']);
  assert.equal(view.queryByTestId('retest-model-options-error'), null);
});

for (const { name, overrides, listCalls } of [
  {
    name: 'source run lookup fails',
    overrides: {
      onGetRun: async () => {
        throw new Error('cannot read source run');
      },
    },
    listCalls: [],
  },
  {
    name: 'source run lookup returns a different run',
    overrides: {
      onGetRun: async () => ({
        id: 'other-run',
        projectId: selectedProject.id,
      }),
    },
    listCalls: [],
  },
  {
    name: 'project model lookup fails',
    overrides: {
      onListProjectModels: async () => {
        throw new Error('cannot read project models');
      },
    },
    listCalls: [[projectA, { limit: 100 }]],
  },
]) {
  test(`original no-model retest is available when ${name}`, async (t) => {
    const view = detail(overrides);
    t.after(view.unmount);
    await renderFinding(view);

    assert.deepEqual(view.apiCalls.listProjectModels, listCalls);
    assert.deepEqual(modelIds(view), ['']);
    assert.equal(modelButton(view).props.disabled, true);
    assert.match(
      view.textOf(view.findByTestId('retest-model-options-error')),
      /仍可使用上方「重测」/,
    );
    const originalRetest = view.findByTestId('btn-retest-finding');
    assert.equal(originalRetest.props.disabled, false);
    originalRetest.props.onClick();
    await flushAsync(1);
    assert.deepEqual(view.apiCalls.retestFinding, [[findingA.id, undefined]]);
  });
}
