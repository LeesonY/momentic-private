import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { validateApprovedAuthState } from '../dist/auth-state.js';
import { BrowserSessionImpl } from '../dist/index.js';
import {
  approvedSessionStorageMarkerKeys,
  captureApprovedSessionStorage,
  captureSessionStorageDocumentId,
  captureSessionStorageFromPage,
  installApprovedSessionStorage,
  installSessionStorageMonitor,
  sessionStorageMonitorKeys,
} from '../dist/session-storage.js';

const APPROVED = 'https://approved.example.test';
const FOREIGN = 'https://foreign.example.test';
const TOKEN = 'session-token-value-never-log-28f1';

function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(name) {
      return values.has(name) ? values.get(name) : null;
    },
    setItem(name, value) {
      values.set(String(name), String(value));
    },
    removeItem(name) {
      values.delete(name);
    },
    clear() {
      values.clear();
    },
    key(index) {
      return [...values.keys()][index] ?? null;
    },
    get length() {
      return values.size;
    },
    entries() {
      return [...values.entries()];
    },
  };
}

async function runInitScript(script, origin, pageStorage) {
  const listeners = new Map();
  const oldWindow = globalThis.window;
  const oldLocation = globalThis.location;
  globalThis.window = {
    sessionStorage: pageStorage,
    addEventListener(name, listener) {
      listeners.set(name, listener);
    },
  };
  globalThis.location = { origin };
  try {
    await script.callback(script.argument);
    return listeners;
  } finally {
    if (oldWindow === undefined) delete globalThis.window;
    else globalThis.window = oldWindow;
    if (oldLocation === undefined) delete globalThis.location;
    else globalThis.location = oldLocation;
  }
}

test('approved sessionStorage restores once per tab, including logout then navigation', async () => {
  const state = validateApprovedAuthState(
    {
      origins: [
        {
          origin: APPROVED,
          localStorage: [{ name: 'local-token', value: 'local' }],
          sessionStorage: [{ name: 'token', value: TOKEN }],
        },
      ],
    },
    [APPROVED],
  );
  const scripts = [];
  const fakeContext = {
    async addInitScript(callback, argument) {
      scripts.push({ callback, argument });
    },
  };
  await installApprovedSessionStorage(fakeContext, state);
  assert.equal(scripts.length, 1);

  const firstTab = storage();
  const initialPageListeners = await runInitScript(
    scripts[0],
    APPROVED,
    firstTab,
  );
  const marker = [...approvedSessionStorageMarkerKeys(fakeContext)][0];
  assert.ok(marker?.startsWith('__localqa_session_restore_v1_'));
  assert.equal(firstTab.getItem('token'), TOKEN);
  assert.equal(firstTab.getItem(marker), '1');

  const foreignTab = storage();
  await runInitScript(scripts[0], FOREIGN, foreignTab);
  assert.equal(foreignTab.length, 0, 'unapproved origins receive no storage');

  // A window.open same-origin tab clones opener storage, including the marker.
  const inheritedTab = storage(Object.fromEntries(firstTab.entries()));
  await runInitScript(scripts[0], APPROVED, inheritedTab);
  assert.equal(inheritedTab.getItem('token'), TOKEN);
  assert.equal(inheritedTab.getItem(marker), '1');

  // Full logout clears everything. pagehide re-establishes only the internal
  // one-time marker, so the next document does not restore the old token.
  firstTab.clear();
  initialPageListeners.get('pagehide')();
  assert.equal(firstTab.getItem('token'), null);
  assert.equal(firstTab.getItem(marker), '1');
  await runInitScript(scripts[0], APPROVED, firstTab);
  assert.equal(firstTab.getItem('token'), null);

  // A fresh top-level tab with no opener-copy gets its own first restore.
  const independentTab = storage();
  await runInitScript(scripts[0], APPROVED, independentTab);
  assert.equal(independentTab.getItem('token'), TOKEN);
});

test('session storage capture reads only approved open-page origins and strips internal markers', async () => {
  const state = validateApprovedAuthState(
    {
      origins: [
        {
          origin: APPROVED,
          localStorage: [],
          sessionStorage: [{ name: 'token', value: TOKEN }],
        },
      ],
    },
    [APPROVED],
  );
  const fakeContext = {
    pages: () => [],
    async addInitScript() {},
  };
  await installApprovedSessionStorage(fakeContext, state);
  const marker = [...approvedSessionStorageMarkerKeys(fakeContext)][0];
  const approvedStorage = storage({ token: TOKEN, [marker]: '1' });
  const foreignStorage = storage({ foreign: 'must-not-export' });
  fakeContext.pages = () => [
    awaitablePage(APPROVED, approvedStorage),
    awaitablePage(FOREIGN, foreignStorage),
  ];
  const captured = await captureApprovedSessionStorage(
    fakeContext,
    new Set([APPROVED]),
  );
  assert.deepEqual(captured, [
    { origin: APPROVED, sessionStorage: [{ name: 'token', value: TOKEN }] },
  ]);
  const serialized = JSON.stringify(captured);
  assert.equal(serialized.includes(marker), false);
  assert.equal(serialized.includes('must-not-export'), false);
});

function awaitablePage(origin, pageStorage) {
  // Kept synchronous like BrowserContext.pages(); only evaluate is async.
  return {
    context: () => ({ pages: () => [] }),
    url: () => `${origin}/already-open`,
    async evaluate(callback, markerKeys) {
      const oldWindow = globalThis.window;
      globalThis.window = { sessionStorage: pageStorage };
      try {
        return await callback(markerKeys);
      } finally {
        if (oldWindow === undefined) delete globalThis.window;
        else globalThis.window = oldWindow;
      }
    },
  };
}

test('approved auth keys in an already-open approved frame are exportable', async () => {
  const frameOrigin = 'https://login-frame.example.test';
  const main = awaitablePage(APPROVED, storage({ token: TOKEN }));
  const frame = awaitablePage(
    frameOrigin,
    storage({ 'frame-token': 'frame-login-token-1234' }),
  );
  main.frames = () => [main, frame];
  const context = { pages: () => [main] };
  assert.deepEqual(
    await captureApprovedSessionStorage(
      context,
      new Set([APPROVED, frameOrigin]),
      (origin) => (origin === APPROVED ? ['token'] : ['frame-token']),
    ),
    [
      { origin: APPROVED, sessionStorage: [{ name: 'token', value: TOKEN }] },
      {
        origin: frameOrigin,
        sessionStorage: [
          { name: 'frame-token', value: 'frame-login-token-1234' },
        ],
      },
    ],
  );
});

test('session-storage export includes only tracked login keys before applying export limits', async () => {
  const state = storage({ token: TOKEN, SYSTEM_DICT: 'x'.repeat(6000) });
  const context = { pages: () => [awaitablePage(APPROVED, state)] };
  assert.deepEqual(
    await captureApprovedSessionStorage(context, new Set([APPROVED]), () => [
      'token',
    ]),
    [{ origin: APPROVED, sessionStorage: [{ name: 'token', value: TOKEN }] }],
  );
});

test('capture enforces limits for tracked export values', async () => {
  const tooMany = storage(
    Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [`key-${index}`, 'v']),
    ),
  );
  const context = { pages: () => [awaitablePage(APPROVED, tooMany)] };
  await assert.rejects(
    captureApprovedSessionStorage(context, new Set([APPROVED])),
    (error) => error.code === 'VALIDATION_ERROR',
  );
});

test('a hung page storage read fails closed within a bounded time', async () => {
  const startedAt = Date.now();
  await assert.rejects(
    captureSessionStorageFromPage({ evaluate: () => new Promise(() => {}) }),
    (error) => {
      assert.equal(error.code, 'BROWSER_UNAVAILABLE');
      assert.equal(error.message, 'BROWSER_UNAVAILABLE');
      return true;
    },
  );
  assert.ok(Date.now() - startedAt < 4000);
});

test('capture refuses ambiguous per-tab sessionStorage for the same origin', async () => {
  const one = storage({ token: 'one' });
  const two = storage({ token: 'two' });
  const context = {
    pages: () => [awaitablePage(APPROVED, one), awaitablePage(APPROVED, two)],
  };
  await assert.rejects(
    captureApprovedSessionStorage(context, new Set([APPROVED])),
    (error) => {
      assert.equal(error.code, 'VALIDATION_ERROR');
      assert.equal(error.message, 'VALIDATION_ERROR');
      assert.equal(error.message.includes('one'), false);
      assert.equal(error.message.includes('two'), false);
      return true;
    },
  );
});

test('the monitor retains values written then removed before post-action capture', async () => {
  let bindingName;
  let binding;
  let initScript;
  let initArgs;
  const context = {
    async exposeBinding(name, callback) {
      bindingName = name;
      binding = callback;
    },
    async addInitScript(script, args) {
      initScript = script;
      initArgs = args;
    },
  };
  const changes = [];
  await installSessionStorageMonitor(context, (origin, name, value) => {
    changes.push({ origin, name, value });
    return true;
  });

  class FakeStorage {
    values = new Map();
    get length() {
      return this.values.size;
    }
    key(index) {
      return [...this.values.keys()][index] ?? null;
    }
    getItem(name) {
      return this.values.get(name) ?? null;
    }
    setItem(name, value) {
      this.values.set(String(name), String(value));
    }
    removeItem(name) {
      this.values.delete(String(name));
    }
    clear() {
      this.values.clear();
    }
  }

  const previousWindow = globalThis.window;
  const previousStorage = globalThis.Storage;
  const previousConsole = globalThis.console;
  const fakeConsole = Object.fromEntries(
    ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table'].map(
      (method) => [method, () => {}],
    ),
  );
  const pageWindow = {
    sessionStorage: new FakeStorage(),
    addEventListener() {},
  };
  pageWindow[bindingName] = (payload) =>
    Promise.resolve(
      binding({ frame: { url: () => `${APPROVED}/page` } }, payload),
    );
  globalThis.window = pageWindow;
  globalThis.Storage = FakeStorage;
  globalThis.console = fakeConsole;
  try {
    initScript(initArgs);
    pageWindow.sessionStorage.setItem('token', TOKEN);
    pageWindow.sessionStorage.removeItem('token');
    const page = { evaluate: async (callback, input) => callback(input) };
    assert.deepEqual(
      await captureSessionStorageFromPage(
        page,
        new Set(),
        sessionStorageMonitorKeys(context),
        ['large'],
        false,
      ),
      [],
    );
    assert.ok(
      changes.some(
        (change) =>
          change.origin === APPROVED &&
          change.name === 'token' &&
          change.value === TOKEN,
      ),
    );
    pageWindow.sessionStorage.setItem('large', 'x'.repeat(4097));
    await Promise.all([
      ...(pageWindow[sessionStorageMonitorKeys(context).pendingKey] ?? []),
    ]);
    assert.equal(changes.at(-1).name, 'large');
    await assert.rejects(
      captureSessionStorageFromPage(
        page,
        new Set(),
        sessionStorageMonitorKeys(context),
        ['large'],
        true,
      ),
      (error) => error.code === 'VALIDATION_ERROR',
    );
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousStorage === undefined) delete globalThis.Storage;
    else globalThis.Storage = previousStorage;
    globalThis.console = previousConsole;
  }
});

test('init-script installation failures expose only a fixed code', async () => {
  const state = validateApprovedAuthState(
    {
      origins: [
        {
          origin: APPROVED,
          localStorage: [],
          sessionStorage: [{ name: 'token', value: TOKEN }],
        },
      ],
    },
    [APPROVED],
  );
  await assert.rejects(
    installApprovedSessionStorage(
      {
        async addInitScript() {
          throw new Error(TOKEN);
        },
      },
      state,
    ),
    (error) => {
      assert.equal(error.code, 'BROWSER_UNAVAILABLE');
      assert.equal(error.message, 'BROWSER_UNAVAILABLE');
      assert.equal(error.stack.includes(TOKEN), false);
      return true;
    },
  );
});

test('capture failures expose only a fixed code, never stored values', async () => {
  const context = {
    pages: () => [
      {
        url: () => `${APPROVED}/page`,
        async evaluate() {
          throw new Error(TOKEN);
        },
      },
    ],
  };
  await assert.rejects(
    captureApprovedSessionStorage(context, new Set([APPROVED])),
    (error) => {
      assert.equal(error.code, 'BROWSER_UNAVAILABLE');
      assert.equal(error.message, 'BROWSER_UNAVAILABLE');
      assert.equal(error.stack.includes(TOKEN), false);
      return true;
    },
  );
});

function opaqueFrame() {
  return {
    url: () => 'about:blank',
    async evaluate(callback, input) {
      const oldWindow = globalThis.window;
      globalThis.window = {
        get sessionStorage() {
          throw new Error('SecurityError: access denied for opaque origin');
        },
      };
      try {
        return await callback(input);
      } finally {
        if (oldWindow === undefined) delete globalThis.window;
        else globalThis.window = oldWindow;
      }
    },
  };
}

test('opaque-origin documents have no sessionStorage and no monitor id', async () => {
  // The initial about:blank page, sandboxed iframes and error pages throw on
  // window.sessionStorage. They cannot hold storage values, so a privacy
  // barrier must read them as empty rather than fail the whole session.
  assert.deepEqual(await captureSessionStorageFromPage(opaqueFrame()), []);
  assert.equal(
    await captureSessionStorageDocumentId(opaqueFrame(), '__monitor_doc_key'),
    null,
  );
});

function storageSession(frames) {
  const context = new EventEmitter();
  const page = new EventEmitter();
  page.url = () => APPROVED + '/home';
  page.isClosed = () => false;
  page.context = () => context;
  page.frames = () => frames;
  page.evaluate = async () => {};
  context.pages = () => [page];
  context.exposeBinding = async () => {};
  context.close = async () => {};
  const session = new BrowserSessionImpl(
    randomUUID(),
    {
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: [APPROVED],
    },
    context,
    page,
    randomUUID(),
  );
  return session;
}

function frameOver(pageStorage, { failures = 0, detached = false } = {}) {
  let remaining = failures;
  return {
    url: () => APPROVED + '/home',
    isDetached: () => detached,
    async evaluate(callback, input) {
      if (remaining > 0) {
        remaining -= 1;
        throw new Error(
          'Execution context was destroyed, most likely because of a navigation',
        );
      }
      const oldWindow = globalThis.window;
      globalThis.window = { sessionStorage: pageStorage };
      try {
        return await callback(input);
      } finally {
        if (oldWindow === undefined) delete globalThis.window;
        else globalThis.window = oldWindow;
      }
    },
  };
}

test('approved short sessionStorage values honor the minimum masking length', async () => {
  const short = '1234567';
  const session = storageSession([]);
  session.rememberSessionStorageValues(APPROVED, [
    { name: 'state', value: short },
  ]);
  assert.equal(session.recorder.redactAuthenticationText(short), short);
  await session.close();
});

test('only login-related keys are tracked, key names stay visible, and rotated values keep earlier masks', async () => {
  const session = storageSession([]);
  try {
    assert.equal(
      session.noteSessionStorageMutation(APPROVED, 'activeTab', '1'),
      false,
    );
    session.beginPrivateAuthentication();
    assert.equal(
      session.noteSessionStorageMutation(APPROVED, 'accessToken', 'short'),
      true,
    );
    session.endPrivateAuthentication();
    assert.equal(
      session.recorder.redactAuthenticationText('accessToken short'),
      'accessToken short',
    );

    const first = 'first-login-token-0001';
    const rotated = 'rotated-login-token-0002';
    assert.equal(
      session.noteSessionStorageMutation(APPROVED, 'accessToken', first),
      true,
    );
    assert.equal(
      session.recorder.redactAuthenticationText(`accessToken ${first}`),
      'accessToken •',
    );
    assert.equal(
      session.noteSessionStorageMutation(APPROVED, 'accessToken', rotated),
      true,
    );
    assert.equal(
      session.recorder.redactAuthenticationText('accessToken'),
      'accessToken',
    );
    // The rotated-away token may still be valid server-side: keep masking it.
    assert.equal(session.recorder.redactAuthenticationText(first), '•');
    assert.equal(session.recorder.redactAuthenticationText(rotated), '•');
    // The history is bounded per key.
    for (let index = 0; index < 16; index += 1)
      session.noteSessionStorageMutation(
        APPROVED,
        'accessToken',
        `later-login-token-${String(index).padStart(4, '0')}`,
      );
    assert.equal(session.recorder.redactAuthenticationText(first), first);
    assert.equal(
      session.recorder.redactAuthenticationText('later-login-token-0015'),
      '•',
    );
  } finally {
    await session.close();
  }
});

test('a navigation during storage observation is retried without poisoning later observations', async () => {
  const session = storageSession([
    frameOver(storage({ token: TOKEN }), { failures: 1 }),
    frameOver(storage(), { detached: true }),
  ]);
  assert.equal(await session.rememberCurrentSessionStorage(), true);
  assert.deepEqual(session.trackedSessionStorageNames(APPROVED), []);
  assert.equal(await session.rememberCurrentSessionStorage(), true);
});

test('a storage observer setup failure is local and returns false', async () => {
  const session = storageSession([]);
  session.context.pages = () => {
    throw new Error('temporary page enumeration failure');
  };
  assert.equal(
    await session.rememberCurrentSessionStorage({ allPages: true }),
    false,
  );
  await session.close();
});

test('a failed barrier does not poison a later successful observation', async () => {
  const session = storageSession([
    frameOver(storage({ token: TOKEN }), { failures: 3 }),
  ]);
  assert.equal(await session.rememberCurrentSessionStorage(), false);
  assert.equal(await session.rememberCurrentSessionStorage(), true);
  await session.close();
});

test('a failed storage observation does not reject snapshots or tool actions', async () => {
  const session = storageSession([]);
  const snapshot = {
    snapshotId: randomUUID(),
    pageId: session.activePageId,
    stateVersion: 1,
    displayUrl: `${APPROVED}/home`,
    title: 'Public title',
    nodes: [],
    consoleSummary: [],
    networkSummary: [],
  };
  session.currentSnapshot = snapshot;
  session.rememberCurrentSessionStorage = async () => false;
  session.executor.execute = async () => ({
    result: { status: 'succeeded', data: snapshot },
    snapshot,
  });
  try {
    assert.equal((await session.getSnapshot()).title, 'Public title');
    assert.equal(
      (await session.executeTool({ name: 'observe', args: {} })).status,
      'succeeded',
    );
  } finally {
    await session.close();
  }
});

test('a recording barrier failure suppresses one publication attempt only', async () => {
  const session = storageSession([]);
  session.recordingEnabled = true;
  session.context.exposeBinding = undefined;
  session.recordingBarrierFailed = true;
  try {
    assert.equal(await session.getRecording(), null);
    assert.ok(await session.getRecording());
  } finally {
    await session.close();
  }
});

test('runtime observation does not apply auth-state export limits', async () => {
  const oversizedFrame = frameOver(
    storage(
      Object.fromEntries(
        Array.from({ length: 33 }, (_, index) => ['key-' + index, 'v']),
      ),
    ),
  );
  const session = storageSession([oversizedFrame]);
  assert.equal(await session.rememberCurrentSessionStorage(), true);
  await assert.rejects(captureSessionStorageFromPage(oversizedFrame), {
    code: 'VALIDATION_ERROR',
  });
});

test('sessionStorage monitor pagehide skips barrier binding when idle and flushes when writes are in flight', async () => {
  let exposedName = '';
  let exposedHandler;
  let initScript;
  const context = {
    async exposeBinding(name, handler) {
      exposedName = name;
      exposedHandler = handler;
    },
    async addInitScript(callback, argument) {
      initScript = { callback, argument };
    },
  };
  await installSessionStorageMonitor(context, () => true);

  const pageStorage = storage();
  const listeners = new Map();
  const bindingCalls = [];
  let releasePendingWrite;
  const fakeWindow = {
    sessionStorage: pageStorage,
    addEventListener(name, listener) {
      listeners.set(name, listener);
    },
    [exposedName]: (payload) => {
      bindingCalls.push(payload);
      if (payload && payload.name === 'token') {
        return new Promise((resolve) => {
          releasePendingWrite = () =>
            resolve(
              exposedHandler(
                { frame: { url: () => `${APPROVED}/app` } },
                payload,
              ),
            );
        });
      }
      return Promise.resolve(
        exposedHandler({ frame: { url: () => `${APPROVED}/app` } }, payload),
      );
    },
  };
  const oldWindow = globalThis.window;
  const oldStorage = globalThis.Storage;
  globalThis.window = fakeWindow;
  globalThis.Storage = {
    prototype: {
      setItem: pageStorage.setItem,
      removeItem: pageStorage.removeItem,
      clear: pageStorage.clear,
    },
  };
  try {
    initScript.callback(initScript.argument);
    const pagehide = listeners.get('pagehide');
    assert.equal(typeof pagehide, 'function');

    // Idle unload: no pending writes -> no spurious barrier binding call.
    pagehide();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(bindingCalls, []);

    // In-flight write: pagehide flushes pending write and sends barrier.
    fakeWindow.sessionStorage.token = TOKEN;
    assert.equal(bindingCalls.length, 1);
    assert.deepEqual(bindingCalls[0], { name: 'token', value: TOKEN });
    pagehide();
    releasePendingWrite();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(bindingCalls, [
      { name: 'token', value: TOKEN },
      { barrier: true },
    ]);
  } finally {
    if (oldWindow === undefined) delete globalThis.window;
    else globalThis.window = oldWindow;
    if (oldStorage === undefined) delete globalThis.Storage;
    else globalThis.Storage = oldStorage;
  }
});
