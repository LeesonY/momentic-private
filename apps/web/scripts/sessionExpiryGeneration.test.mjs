import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { isUnauthenticatedApiError } from '../src/components/session/workbenchState.ts';

const require = createRequire(new URL('../package.json', import.meta.url));
const { transformSync } = createRequire(require.resolve('vite'))('esbuild');

function mount(path, exportName, imports, window) {
  const slots = [];
  let cursor = 0;
  let effects = { layout: [], passive: [] };
  const changed = (previous, deps) =>
    !previous ||
    previous.length !== deps.length ||
    deps.some((dep, index) => !Object.is(dep, previous[index]));
  const queueEffect = (phase, effect, deps) => {
    const index = cursor++;
    if (changed(slots[index]?.deps, deps)) {
      effects[phase].push(() => {
        slots[index]?.cleanup?.();
        slots[index] = { phase, deps, cleanup: effect() };
      });
    }
  };
  const flushEffects = (phase) => {
    const pending = effects[phase];
    effects[phase] = [];
    for (const effect of pending) effect();
  };
  const React = {
    createContext: () => ({ Provider: 'Provider' }),
    createElement: (type, props) => ({ type, props }),
    useState(initial) {
      const index = cursor++;
      const slot = (slots[index] ??= {
        value: typeof initial === 'function' ? initial() : initial,
      });
      return [
        slot.value,
        (value) => {
          slot.value = typeof value === 'function' ? value(slot.value) : value;
        },
      ];
    },
    useRef(value) {
      return (slots[cursor++] ??= { current: value });
    },
    useCallback(callback, deps) {
      const index = cursor++;
      if (changed(slots[index]?.deps, deps)) slots[index] = { callback, deps };
      return slots[index].callback;
    },
    useEffect: (effect, deps) => queueEffect('passive', effect, deps),
    useLayoutEffect: (effect, deps) => queueEffect('layout', effect, deps),
  };
  const module = { exports: {} };
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const { code } = transformSync(source, { loader: 'tsx', format: 'cjs' });
  new Function('require', 'module', 'exports', 'window', code)(
    (specifier) => {
      if (specifier === 'react') return React;
      assert.ok(
        Object.hasOwn(imports, specifier),
        `Unexpected import ${specifier}`,
      );
      return imports[specifier];
    },
    module,
    module.exports,
    window,
  );
  return {
    render({ deferPassive = false } = {}) {
      cursor = 0;
      effects = { layout: [], passive: [] };
      const tree = module.exports[exportName]({});
      flushEffects('layout');
      if (!deferPassive) flushEffects('passive');
      return tree;
    },
    flushPassive: () => flushEffects('passive'),
    unmount({ deferPassive = false } = {}) {
      for (const slot of slots) {
        if (deferPassive && slot.phase === 'passive') continue;
        slot.cleanup?.();
        delete slot.cleanup;
      }
    },
  };
}

async function setup(endpoint, overrides = {}) {
  const intervals = new Map();
  let timerId = 0;
  const window = {
    location: { hash: '' },
    addEventListener() {},
    removeEventListener() {},
    setInterval(callback) {
      intervals.set(++timerId, callback);
      return timerId;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
  };
  const sent = Promise.withResolvers();
  const response = Promise.withResolvers();
  const run = {
    id: 'run',
    creatorId: 'user',
    createdAt: new Date().toISOString(),
    status: 'running',
  };
  let logoutCalls = 0;
  let runPolls = 0;
  let inputPolls = 0;
  const user = { id: 'user', globalRole: 'admin' };
  const api = {
    currentUser: async () => user,
    listProjects:
      overrides.listProjects ?? (async () => ({ items: [{ id: 'project' }] })),
    createProject: overrides.createProject,
    login: overrides.login ?? (async () => ({ user })),
    logout: async () => {
      logoutCalls++;
      await overrides.logout?.();
    },
    listRuns: async () => {
      if (++runPolls === 1 && endpoint === 'runs') {
        sent.resolve();
        return response.promise;
      }
      return { items: [run] };
    },
    listRunInputs: async () => {
      if (++inputPolls === 1 && endpoint === 'inputs') {
        sent.resolve();
        return response.promise;
      }
      return { items: [] };
    },
  };
  const provider = mount(
    '../src/state/AppContext.tsx',
    'AppProvider',
    {
      '../api/index.ts': { defaultApiClient: api, isUsingMock: () => false },
      '../utils/projectAdmin.ts': {
        nextProjectAfterRemoval: (items) => items[0] ?? null,
      },
      '../mocks/data.ts': {},
    },
    window,
  );
  provider.render();
  await nextTurn();
  let app = provider.render().props.value;
  const watcher = mount(
    '../src/components/layout/SessionNotificationWatcher.tsx',
    'SessionNotificationWatcher',
    {
      '../../api/index.ts': { defaultApiClient: api },
      '../../state/AppContext.tsx': { useApp: () => app },
      '../ui/AppIcon.tsx': { AppIcon: 'AppIcon' },
      '../sessions/sessionMeta.ts': { sessionTitle: (item) => item.id },
      '../session/workbenchState.ts': { isUnauthenticatedApiError },
    },
    window,
  );
  watcher.render();
  await sent.promise;
  return {
    app,
    window,
    watcher,
    intervals,
    runPolls: () => runPolls,
    logoutCalls: () => logoutCalls,
    renderProvider: () => (app = provider.render().props.value),
    reject401: async () => {
      const error = Object.assign(
        new Error('Unauthorized'),
        endpoint === 'runs' ? { status: 401 } : { code: 'UNAUTHENTICATED' },
      );
      response.reject(error);
      await nextTurn();
    },
  };
}

for (const endpoint of ['runs', 'inputs']) {
  test(`an old ${endpoint} 401 cannot expire a same-user re-login even before re-render`, async () => {
    const h = await setup(endpoint);
    const generation = h.app.getSessionGeneration();
    assert.notEqual(generation, null);
    await h.app.login('user');
    assert.notEqual(h.app.getSessionGeneration(), generation);
    await h.reject401();
    assert.equal(h.window.location.hash, '#/home');
    assert.equal(h.logoutCalls(), 0);
    assert.equal(h.intervals.size, 1);
    assert.equal(h.renderProvider().currentUser.id, 'user');

    h.intervals.values().next().value();
    await nextTurn();
    assert.equal(h.runPolls(), 2, 'the current session can keep polling');
    h.watcher.unmount();
  });
}

test('an unmounted runs poll cannot expire a session before passive cleanup', async () => {
  const h = await setup('runs');
  const generation = h.app.getSessionGeneration();
  h.watcher.unmount({ deferPassive: true });
  await h.reject401();
  assert.equal(h.renderProvider().getSessionGeneration(), generation);
  assert.equal(h.renderProvider().currentUser.id, 'user');
  assert.equal(h.window.location.hash, '');
  assert.equal(h.logoutCalls(), 0);
  h.watcher.unmount();
});

test('an old inputs 401 cannot expire the session between project commit and passive cleanup', async () => {
  const h = await setup('inputs');
  const generation = h.app.getSessionGeneration();
  h.app.setCurrentProject({ id: 'other-project' });
  h.renderProvider();
  h.watcher.render({ deferPassive: true });
  await h.reject401();
  assert.equal(h.renderProvider().getSessionGeneration(), generation);
  assert.equal(h.renderProvider().currentProject.id, 'other-project');
  assert.equal(h.window.location.hash, '');
  assert.equal(h.logoutCalls(), 0);
  h.watcher.flushPassive();
  await nextTurn();
  assert.equal(h.runPolls(), 2);
  assert.equal(h.intervals.size, 1);
  h.watcher.unmount();
});

test('a login in progress prevents a late 401 from interrupting it', async () => {
  const login = Promise.withResolvers();
  const h = await setup('runs', { login: () => login.promise });
  const signingIn = h.app.login('user');
  assert.equal(h.app.getSessionGeneration(), null);
  await h.reject401();
  assert.equal(h.window.location.hash, '');
  assert.equal(h.logoutCalls(), 0);
  assert.equal(h.intervals.size, 1);

  login.resolve({ user: { id: 'user' } });
  await signingIn;
  assert.notEqual(h.app.getSessionGeneration(), null);
  assert.equal(h.window.location.hash, '#/home');
  h.watcher.unmount();
});

test('a failed login restores polling without making the previous generation current', async () => {
  const error = new Error('invalid credentials');
  const h = await setup('runs', {
    login: async () => {
      throw error;
    },
  });
  const previous = h.app.getSessionGeneration();
  await assert.rejects(h.app.login('user'), error);
  assert.notEqual(h.app.getSessionGeneration(), null);
  assert.notEqual(h.app.getSessionGeneration(), previous);
  await h.reject401();
  assert.equal(h.renderProvider().currentUser.id, 'user');
  assert.equal(h.window.location.hash, '');
  assert.equal(h.intervals.size, 1);
  h.watcher.unmount();
});

test('a failed login queued behind manual logout cannot restore the signed-out session', async () => {
  const logout = Promise.withResolvers();
  const error = new Error('invalid credentials');
  let loginCalls = 0;
  const h = await setup('runs', {
    logout: () => logout.promise,
    login: async () => {
      loginCalls++;
      throw error;
    },
  });
  const signingOut = h.app.logout();
  const signInRejected = assert.rejects(h.app.login('user'), error);
  await nextTurn();
  assert.equal(h.logoutCalls(), 1);
  assert.equal(loginCalls, 0);
  await h.reject401();
  logout.resolve();
  await signingOut;
  await signInRejected;
  assert.equal(loginCalls, 1);
  assert.equal(h.renderProvider().currentUser, null);
  assert.equal(h.app.getSessionGeneration(), null);
  assert.equal(h.window.location.hash, '#/login');
  h.watcher.unmount();
});

test('a successful login finishes project and route initialization before a queued login fails', async () => {
  const projects = Promise.withResolvers();
  const error = new Error('invalid credentials');
  let loginCalls = 0;
  let listCalls = 0;
  const newUser = { id: 'new-user' };
  const h = await setup('runs', {
    login: async () => {
      if (++loginCalls === 1) return { user: newUser };
      throw error;
    },
    listProjects: async () =>
      ++listCalls === 1 ? { items: [{ id: 'project' }] } : projects.promise,
  });
  await h.reject401();
  h.watcher.unmount();

  const expired = h.renderProvider();
  const signingIn = expired.login('new-user');
  const laterFailure = assert.rejects(expired.login('wrong-user'), error);
  await nextTurn();
  assert.equal(listCalls, 2, 'the first login is still selecting a project');
  assert.equal(
    loginCalls,
    1,
    'the second login has not sent its cookie request',
  );
  assert.equal(h.app.getSessionGeneration(), null);

  const project = { id: 'new-project' };
  projects.resolve({ items: [project] });
  await signingIn;
  await laterFailure;
  const active = h.renderProvider();
  assert.equal(loginCalls, 2);
  assert.equal(active.currentUser.id, newUser.id);
  assert.deepEqual(active.currentProject, project);
  assert.notEqual(active.getSessionGeneration(), null);
  assert.equal(h.window.location.hash, '#/home');
});

test('late project creation and refresh cannot undo the expiry notice or restore projects', async () => {
  const created = Promise.withResolvers();
  const refreshed = Promise.withResolvers();
  let listCalls = 0;
  const h = await setup('inputs', {
    createProject: () => created.promise,
    listProjects: async () =>
      ++listCalls === 1 ? { items: [{ id: 'project' }] } : refreshed.promise,
  });
  const creating = h.app.createProject('test project');
  const refreshing = h.app.refreshProjects();
  await h.reject401();
  created.resolve({ id: 'created' });
  await creating;
  refreshed.resolve({ items: [{ id: 'project' }] });
  await refreshing;
  const expired = h.renderProvider();
  assert.deepEqual(expired.projects, []);
  assert.equal(expired.currentProject, null);
  assert.equal(expired.routeParams.sessionExpired, '1');
  assert.equal(h.window.location.hash, '#/login?sessionExpired=1');
  h.watcher.unmount();
});

test('the current 401 clears local session and shows expiry, not a cookie-bearing logout', async () => {
  const h = await setup('inputs');
  await h.reject401();
  const expired = h.renderProvider();
  assert.equal(expired.currentUser, null);
  assert.equal(expired.currentProject, null);
  assert.equal(expired.getSessionGeneration(), null);
  assert.deepEqual(expired.routeParams, { sessionExpired: '1' });
  assert.equal(h.window.location.hash, '#/login?sessionExpired=1');
  assert.equal(h.intervals.size, 0);
  assert.equal(h.logoutCalls(), 0);
  h.watcher.unmount();

  await expired.login('user');
  await h.renderProvider().logout();
  assert.equal(h.logoutCalls(), 1, 'manual logout still calls the API');
  assert.equal(h.window.location.hash, '#/login');
});
