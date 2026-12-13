import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import {
  SessionRecorder,
  BrowserSessionImpl,
  createPrivateAuthPort,
  createTrustedBrowserAuthPrimitives,
} from '../dist/index.js';

const ids = () => ({
  projectId: randomUUID(),
  runId: randomUUID(),
  taskId: randomUUID(),
});
const account = 'fixture-private-account';
const password = 'fixture-private-password+/';
const encodedPassword = encodeURIComponent(password);

function accountEchoButton() {
  return {
    nodeId: 'account-echo',
    role: 'button',
    name: `Welcome ${account}`,
    text: `Account details ${encodedPassword}`,
    activationLabel: account,
    activationLabels: [encodedPassword, 'Open profile'],
  };
}

function assertAccountEchoRedacted(node) {
  assert.equal(node.name, 'Welcome •');
  assert.equal(node.text, 'Account details %E2%80%A2');
  assert.deepEqual(
    [node.activationLabel, ...(node.activationLabels ?? [])].filter(
      (label) => label?.includes(account) || label?.includes(encodedPassword),
    ),
    [],
    'activation captions must not expose raw or URL-encoded credentials',
  );
  assert.ok(node.activationLabels?.includes('Open profile'));
}

test('private sign-in never records console, error or network content', () => {
  const recorder = new SessionRecorder(ids());
  const page = new EventEmitter();
  recorder.attachToPage(page);
  recorder.beginPrivateAuthentication();
  let reads = 0;
  const sensitive = () => {
    reads++;
    return password;
  };
  page.emit('console', { text: sensitive, type: () => 'log' });
  page.emit('pageerror', {
    get message() {
      return sensitive();
    },
  });
  page.emit('request', { url: sensitive });
  page.emit('response', { url: sensitive });
  page.emit('requestfailed', { url: sensitive });
  assert.equal(reads, 0);
  recorder.endPrivateAuthentication();
  assert.deepEqual(recorder.getRawConsole(), []);
  assert.deepEqual(recorder.getRawNetwork(), []);
});

test('sessionStorage secrets are redacted while diagnostics remain enabled', () => {
  const recorder = new SessionRecorder(ids());
  const page = new EventEmitter();
  recorder.attachToPage(page);
  recorder.replaceAuthenticationValues(['known-session-secret-token']);
  let reads = 0;
  const secret = () => {
    reads++;
    return 'known-session-secret-token';
  };
  page.emit('console', { text: secret, type: () => 'log' });
  page.emit('request', {
    url: secret,
    method: () => 'GET',
    resourceType: () => 'xhr',
  });
  assert.ok(reads >= 2);
  assert.equal(
    JSON.stringify(recorder.getRawConsole()).includes(
      'known-session-secret-token',
    ),
    false,
  );
  assert.equal(
    JSON.stringify(recorder.getRawNetwork()).includes(
      'known-session-secret-token',
    ),
    false,
  );
  assert.equal(recorder.getRawNetwork().length, 1);
});

test('known credentials stay redacted after an in-place sign-in ends', () => {
  const recorder = new SessionRecorder(ids());
  const page = new EventEmitter();
  recorder.attachToPage(page);
  recorder.beginPrivateAuthentication();
  recorder.rememberAuthenticationValue(account);
  recorder.rememberAuthenticationValue(password);
  recorder.endPrivateAuthentication();
  page.emit('console', {
    text: () => `Welcome ${account}, ${password}`,
    type: () => 'info',
  });
  page.emit('request', {
    url: () => `https://app.example.test/${account}`,
    method: () => 'GET',
    resourceType: () => 'document',
  });
  const stored = JSON.stringify(recorder.getSnapshotSummaries());
  assert.ok(!stored.includes(account));
  assert.ok(!stored.includes(password));
  assert.match(stored, /Welcome/);
  assert.equal(recorder.getRawNetwork().length, 1);
});

test('credentials are redacted before network URLs and errors are clipped', () => {
  const recorder = new SessionRecorder(ids());
  const page = new EventEmitter();
  recorder.attachToPage(page);
  recorder.rememberAuthenticationValue(account);
  const padding = 'x'.repeat(990);
  const request = {
    url: () => `https://app.example.test/${padding}${account}`,
    method: () => 'GET',
    resourceType: () => 'document',
    failure: () => ({ errorText: `${padding}${account}` }),
  };
  page.emit('request', request);
  page.emit('response', {
    url: request.url,
    request: () => request,
    status: () => 200,
  });
  page.emit('requestfailed', request);
  const stored = JSON.stringify(recorder.getRawNetwork());
  assert.ok(!stored.includes(account));
  assert.ok(
    !stored.includes(account.slice(0, 6)),
    'clipping must not retain a partial account value',
  );
});

test('later task snapshots redact credentials without exporting browser storage', async () => {
  const options = ids();
  const page = new EventEmitter();
  const context = new EventEmitter();
  context.close = async () => {};
  const session = new BrowserSessionImpl(
    randomUUID(),
    options,
    context,
    page,
    randomUUID(),
  );
  const original = {
    snapshotId: randomUUID(),
    pageId: session.activePageId,
    displayUrl: `https://app.example.test/${account}`,
    title: account,
    nodes: [
      {
        role: 'textbox',
        name: account,
        text: password,
        // The account box really holds the saved account after an in-place
        // sign-in; its current value must be redacted like any other text, and
        // so must its placeholder hint.
        value: account,
        placeholder: account,
        nodeId: 'observed',
      },
      accountEchoButton(),
    ],
    consoleSummary: [password],
    networkSummary: [{ url: account, summary: password }],
  };
  session.currentSnapshot = original;
  session.rememberAuthenticationValue(account);
  session.rememberAuthenticationValue(password);
  const snapshot = await session.getSnapshot();
  assertAccountEchoRedacted(snapshot.nodes[1]);
  const text = JSON.stringify(snapshot);
  assert.ok(!text.includes(account));
  assert.ok(!text.includes(password));
  assert.ok(!text.includes('storageState'));
  assert.equal(snapshot.nodes[0].value, '•');
  assert.equal(snapshot.nodes[0].placeholder, '•');
  assert.equal(snapshot.snapshotId, original.snapshotId);
  assert.equal(snapshot.nodes[0].nodeId, 'observed');
  assert.equal(original.title, account);
  assert.deepEqual(original.nodes[1], accountEchoButton());
  await session.close();
});

test('no-secret screenshot is discarded if a login value is learned during capture', async () => {
  const token = 'captured-during-screenshot-token-1d3c';
  const origin = 'https://app.example.test';
  const values = new Map();
  const sessionStorage = {
    get length() {
      return values.size;
    },
    key(index) {
      return [...values.keys()][index] ?? null;
    },
    getItem(name) {
      return values.get(name) ?? null;
    },
  };
  const context = new EventEmitter();
  context.pages = () => [page];
  context.exposeBinding = async () => {};
  context.close = async () => {};
  const page = new EventEmitter();
  page.url = () => `${origin}/home`;
  page.isClosed = () => false;
  page.context = () => context;
  page.frames = () => [page];
  page.evaluate = async (callback, input) => {
    const previous = globalThis.window;
    globalThis.window = { sessionStorage };
    try {
      return await callback(input);
    } finally {
      if (previous === undefined) delete globalThis.window;
      else globalThis.window = previous;
    }
  };
  const session = new BrowserSessionImpl(
    randomUUID(),
    { ...ids(), allowedOrigins: [origin] },
    context,
    page,
    randomUUID(),
  );
  session.beginPrivateAuthentication();
  const artifact = {
    id: randomUUID(),
    projectId: randomUUID(),
    runId: randomUUID(),
    kind: 'screenshot',
    status: 'available',
    bytes: 1,
    sha256: '0'.repeat(64),
    contentUrl: 'memory://late-token.png',
    redaction: 'not_needed',
    error: null,
    createdAt: new Date().toISOString(),
    taskId: randomUUID(),
    stepId: null,
    caseId: null,
    snapshotId: null,
  };
  const discarded = [];
  session.recorder.captureScreenshot = async () => {
    values.set('access-token', token);
    assert.equal(
      session.noteSessionStorageMutation(origin, 'access-token', token),
      true,
    );
    return artifact;
  };
  session.recorder.discardScreenshotArtifact = (value) => discarded.push(value);
  try {
    await assert.rejects(
      session.captureScreenshot(),
      (error) => error.code === 'BROWSER_UNAVAILABLE',
    );
    assert.deepEqual(discarded, [artifact]);
  } finally {
    await session.close();
  }
});

test('a storage check failure discards only that screenshot and the next capture works', async () => {
  const token = 'screenshot-race-session-token-02ff';
  const rotated = 'screenshot-rotated-session-token-7c31';
  const origin = 'https://app.example.test';
  const values = new Map([['access-token', token]]);
  const sessionStorage = {
    get length() {
      return values.size;
    },
    key(index) {
      return [...values.keys()][index] ?? null;
    },
    getItem(name) {
      return values.get(name) ?? null;
    },
    setItem(name, value) {
      values.set(name, value);
    },
  };
  const context = new EventEmitter();
  context.pages = () => [page];
  context.exposeBinding = async () => {};
  context.close = async () => {};
  const page = new EventEmitter();
  page.url = () => `${origin}/home`;
  page.isClosed = () => false;
  page.context = () => context;
  page.evaluate = async (callback, input) => {
    const oldWindow = globalThis.window;
    const oldDocument = globalThis.document;
    const oldNodeFilter = globalThis.NodeFilter;
    globalThis.window = { sessionStorage };
    globalThis.document = {
      body: {},
      createTreeWalker: () => ({ nextNode: () => false }),
      querySelectorAll: () => [],
    };
    globalThis.NodeFilter = { SHOW_TEXT: 4 };
    try {
      return await callback(input);
    } finally {
      if (oldWindow === undefined) delete globalThis.window;
      else globalThis.window = oldWindow;
      if (oldDocument === undefined) delete globalThis.document;
      else globalThis.document = oldDocument;
      if (oldNodeFilter === undefined) delete globalThis.NodeFilter;
      else globalThis.NodeFilter = oldNodeFilter;
    }
  };
  const session = new BrowserSessionImpl(
    randomUUID(),
    {
      ...ids(),
      allowedOrigins: [origin],
      approvedAuthState: {
        origins: [
          {
            origin,
            localStorage: [],
            sessionStorage: [{ name: 'access-token', value: token }],
          },
        ],
      },
    },
    context,
    page,
    randomUUID(),
  );
  const discarded = [];
  const artifact = {
    id: randomUUID(),
    projectId: randomUUID(),
    runId: randomUUID(),
    kind: 'screenshot',
    status: 'available',
    bytes: 10,
    sha256: '0'.repeat(64),
    contentUrl: 'memory://fixture.png',
    redaction: 'not_needed',
    error: null,
    createdAt: new Date().toISOString(),
    taskId: randomUUID(),
    stepId: null,
    caseId: null,
    snapshotId: null,
  };
  let firstCapture = true;
  session.recorder.captureScreenshot = async () => {
    if (firstCapture) {
      values.set('access-token', rotated);
      firstCapture = false;
    }
    return artifact;
  };
  session.recorder.discardScreenshotArtifact = (value) => discarded.push(value);
  try {
    await assert.rejects(
      session.captureScreenshot(),
      (error) => error.code === 'BROWSER_UNAVAILABLE',
    );
    assert.deepEqual(discarded, [artifact]);
    assert.equal((await session.captureScreenshot()).id, artifact.id);
    assert.equal(discarded.length, 1);
    // The rotated-away token stays masked; it can still be valid server-side.
    assert.equal(session.recorder.redactAuthenticationText(token), '•');
    assert.equal(session.recorder.redactAuthenticationText(rotated), '•');
  } finally {
    await session.close();
  }
});

// Let the lock, timeout and cleanup promise chains settle between clock ticks.
async function checkCaptureTimeout(t, session, stages) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let failure;
  const capture = session.captureScreenshot().catch((error) => {
    failure = error;
  });
  await new Promise(setImmediate);
  for (const ms of stages) {
    t.mock.timers.tick(ms - 1);
    await new Promise(setImmediate);
    assert.equal(failure, undefined);
    t.mock.timers.tick(1);
    await new Promise(setImmediate);
  }
  assert.equal(failure?.message, 'CAPTURE_FAILED');
  await capture;
  t.mock.timers.reset();
}

test('a hung screenshot without known secrets is bounded and releases the session lock', async (t) => {
  const session = new BrowserSessionImpl(
    randomUUID(),
    { ...ids(), allowedOrigins: ['https://app.example.test'] },
    new EventEmitter(),
    new EventEmitter(),
    randomUUID(),
  );
  session.context.exposeBinding = undefined;
  const artifact = {
    id: randomUUID(),
    projectId: randomUUID(),
    runId: randomUUID(),
    kind: 'screenshot',
    status: 'available',
    bytes: 1,
    sha256: '0'.repeat(64),
    contentUrl: 'memory://hung.png',
    redaction: 'not_needed',
    error: null,
    createdAt: new Date().toISOString(),
    taskId: randomUUID(),
    stepId: null,
    caseId: null,
    snapshotId: null,
  };
  let hang = true;
  session.recorder.captureScreenshot = async () =>
    hang ? new Promise(() => {}) : artifact;
  try {
    await checkCaptureTimeout(t, session, [10_000]);
    hang = false;
    assert.equal((await session.captureScreenshot()).id, artifact.id);
  } finally {
    await session.close();
  }
});

test('screenshot masking covers the main frame and child frames and restores their DOM', async () => {
  const token = 'frame-session-storage-secret-8a29';
  const origin = 'https://app.example.test';
  const makeStorage = () => ({
    length: 1,
    key: () => 'access-token',
    getItem: () => token,
  });
  const makeFrame = (name) => {
    const observers = [];
    const listeners = new Map();
    let rafCalls = 0;
    let querySelectorAllCalls = 0;

    const shadowText = {
      nodeType: 3,
      data: `${name} shadow ${token}`,
      parentElement: null,
      parentNode: null,
      nextSibling: null,
    };
    const shadowRoot = {
      nodeType: 11,
      host: null,
      firstChild: shadowText,
    };
    shadowText.parentNode = shadowRoot;

    const input = {
      nodeType: 1,
      localName: 'input',
      value: token,
      style: { visibility: '' },
      firstChild: null,
      nextSibling: null,
      parentElement: null,
      parentNode: null,
    };
    const textNode = {
      nodeType: 3,
      data: `${name} ${token}`,
      parentElement: { closest: () => null },
      parentNode: null,
      nextSibling: input,
    };
    const host = {
      nodeType: 1,
      localName: 'test-component',
      shadowRoot,
      style: { visibility: '' },
      firstChild: null,
      nextSibling: textNode,
      parentElement: null,
      parentNode: null,
    };
    shadowRoot.host = host;
    const body = {
      nodeType: 1,
      localName: 'body',
      style: { visibility: '' },
      firstChild: host,
      nextSibling: null,
      parentElement: null,
      parentNode: null,
    };
    host.parentElement = body;
    host.parentNode = body;
    textNode.parentNode = body;
    input.parentElement = body;
    input.parentNode = body;
    const documentElement = {
      nodeType: 1,
      localName: 'html',
      style: { visibility: '' },
      firstChild: body,
      nextSibling: null,
      parentElement: null,
      parentNode: null,
    };
    body.parentElement = documentElement;
    body.parentNode = documentElement;

    class FakeMutationObserver {
      constructor(callback) {
        this.callback = callback;
        this.observed = [];
        this.disconnected = false;
        observers.push(this);
      }
      observe(target, options) {
        this.observed.push({ target, options });
      }
      disconnect() {
        this.disconnected = true;
      }
    }

    const frameWindow = {
      sessionStorage: makeStorage(),
      MutationObserver: FakeMutationObserver,
      addEventListener(type, listener) {
        listeners.set(type, listener);
      },
      removeEventListener(type, listener) {
        if (listeners.get(type) === listener) listeners.delete(type);
      },
      requestAnimationFrame() {
        rafCalls += 1;
        return rafCalls;
      },
      cancelAnimationFrame() {},
    };
    const document = {
      nodeType: 9,
      documentElement,
      body,
      firstChild: documentElement,
      querySelectorAll() {
        querySelectorAllCalls += 1;
        return [];
      },
    };
    const frame = new EventEmitter();
    frame.url = () => `${origin}/${name}`;
    frame.isDetached = () => false;
    frame.window = frameWindow;
    frame.textNode = textNode;
    frame.shadowText = shadowText;
    frame.label = name;
    frame.input = input;
    frame.observers = observers;
    frame.listeners = listeners;
    frame.getStats = () => ({ rafCalls, querySelectorAllCalls });
    frame.deliverMutation = (record) => {
      const oldWindow = globalThis.window;
      const oldDocument = globalThis.document;
      globalThis.window = frameWindow;
      globalThis.document = document;
      try {
        for (const obs of observers) {
          if (!obs.disconnected) obs.callback([record]);
        }
      } finally {
        if (oldWindow === undefined) delete globalThis.window;
        else globalThis.window = oldWindow;
        if (oldDocument === undefined) delete globalThis.document;
        else globalThis.document = oldDocument;
      }
    };
    frame.dispatchFieldEvent = (type, target) => {
      const listener = listeners.get(type);
      listener?.({ target, composedPath: () => [target] });
    };
    frame.evaluate = async (callback, inputValue) => {
      const oldWindow = globalThis.window;
      const oldDocument = globalThis.document;
      const oldNodeFilter = globalThis.NodeFilter;
      globalThis.window = frameWindow;
      globalThis.document = document;
      globalThis.NodeFilter = { SHOW_TEXT: 4 };
      try {
        return callback(inputValue);
      } catch (error) {
        frame.lastEvaluationError = error;
        throw error;
      } finally {
        if (oldWindow === undefined) delete globalThis.window;
        else globalThis.window = oldWindow;
        if (oldDocument === undefined) delete globalThis.document;
        else globalThis.document = oldDocument;
        if (oldNodeFilter === undefined) delete globalThis.NodeFilter;
        else globalThis.NodeFilter = oldNodeFilter;
      }
    };
    return frame;
  };
  const main = makeFrame('main');
  main.isClosed = () => false;
  const child = makeFrame('child');
  const context = new EventEmitter();
  context.pages = () => [main];
  context.exposeBinding = async () => {};
  context.close = async () => {};
  const traceStops = [];
  context.tracing = {
    async start() {},
    async stop(...args) {
      traceStops.push(args);
    },
  };
  main.context = () => context;
  main.frames = () => [main, child];
  const recorder = new SessionRecorder(ids());
  await recorder.startTrace(context);
  const session = new BrowserSessionImpl(
    randomUUID(),
    {
      ...ids(),
      allowedOrigins: [origin],
      approvedAuthState: {
        origins: [
          {
            origin,
            localStorage: [],
            sessionStorage: [{ name: 'access-token', value: token }],
          },
        ],
      },
    },
    context,
    main,
    randomUUID(),
    recorder,
  );
  assert.deepEqual(traceStops, [[]]);
  assert.equal(await recorder.stopTrace(context), null);
  const artifact = {
    id: randomUUID(),
    projectId: randomUUID(),
    runId: randomUUID(),
    kind: 'screenshot',
    status: 'available',
    bytes: 1,
    sha256: '0'.repeat(64),
    contentUrl: 'memory://frame.png',
    redaction: 'masked',
    error: null,
    createdAt: new Date().toISOString(),
    taskId: randomUUID(),
    stepId: null,
    caseId: null,
    snapshotId: null,
  };
  session.recorder.captureScreenshot = async () => {
    for (const frame of [main, child]) {
      assert.equal(frame.getStats().rafCalls, 0);
      assert.equal(frame.getStats().querySelectorAllCalls, 0);
      assert.equal(
        frame.textNode.data,
        `${frame.label} ${'•'.repeat(token.length)}`,
      );
      assert.equal(frame.input.value, '•'.repeat(token.length));
      assert.equal(
        frame.shadowText.data,
        `${frame.label} shadow ${'•'.repeat(token.length)}`,
      );

      frame.textNode.data = `${frame.label} re-render ${token}`;
      frame.deliverMutation({ type: 'characterData', target: frame.textNode });
      frame.shadowText.data = `${frame.label} shadow re-render ${token}`;
      frame.deliverMutation({
        type: 'characterData',
        target: frame.shadowText,
      });
      frame.input.value = token;
      frame.dispatchFieldEvent('input', frame.input);

      assert.equal(
        frame.textNode.data,
        `${frame.label} re-render ${'•'.repeat(token.length)}`,
      );
      assert.equal(frame.input.value, '•'.repeat(token.length));
      assert.equal(
        frame.shadowText.data,
        `${frame.label} shadow re-render ${'•'.repeat(token.length)}`,
      );
      assert.equal(frame.getStats().rafCalls, 0);
    }
    return artifact;
  };
  try {
    assert.equal((await session.captureScreenshot()).id, artifact.id);
    assert.equal(main.textNode.data, `main re-render ${token}`);
    assert.equal(child.textNode.data, `child re-render ${token}`);
    assert.equal(main.input.value, token);
    assert.equal(child.input.value, token);
    assert.equal(main.shadowText.data, `main shadow re-render ${token}`);
    assert.equal(child.shadowText.data, `child shadow re-render ${token}`);
    for (const frame of [main, child]) {
      assert.ok(frame.observers.length >= 2);
      assert.ok(frame.observers.every((obs) => obs.disconnected));
      assert.equal(frame.listeners.size, 0);
    }
  } finally {
    await session.close();
  }
});

test('a hung screenshot frame rejects only that capture and does not retain the session lock', async (t) => {
  const token = 'frame-timeout-session-secret-2b83';
  const origin = 'https://app.example.test';
  const context = new EventEmitter();
  context.close = async () => {};
  context.exposeBinding = async () => {};
  const page = new EventEmitter();
  page.url = () => `${origin}/home`;
  page.isClosed = () => false;
  page.context = () => context;
  const values = new Map([['token', token]]);
  const storage = {
    get length() {
      return values.size;
    },
    key(index) {
      return [...values.keys()][index] ?? null;
    },
    getItem(name) {
      return values.get(name) ?? null;
    },
  };
  const frameWindow = {
    sessionStorage: storage,
    addEventListener() {},
    removeEventListener() {},
  };
  const document = {
    body: {},
    createTreeWalker: () => ({ nextNode: () => false }),
    querySelectorAll: () => [],
  };
  let hangScreenshotScripts = true;
  const frame = new EventEmitter();
  frame.url = () => `${origin}/frame`;
  frame.isDetached = () => false;
  frame.evaluate = async (callback, input) => {
    if (
      hangScreenshotScripts &&
      ['maskScreenshotFrame', 'restoreScreenshotFrame'].includes(callback.name)
    )
      return new Promise(() => {});
    const oldWindow = globalThis.window;
    const oldDocument = globalThis.document;
    const oldNodeFilter = globalThis.NodeFilter;
    globalThis.window = frameWindow;
    globalThis.document = document;
    globalThis.NodeFilter = { SHOW_TEXT: 4 };
    try {
      return callback(input);
    } finally {
      if (oldWindow === undefined) delete globalThis.window;
      else globalThis.window = oldWindow;
      if (oldDocument === undefined) delete globalThis.document;
      else globalThis.document = oldDocument;
      if (oldNodeFilter === undefined) delete globalThis.NodeFilter;
      else globalThis.NodeFilter = oldNodeFilter;
    }
  };
  page.frames = () => [frame];
  context.pages = () => [page];
  const session = new BrowserSessionImpl(
    randomUUID(),
    {
      ...ids(),
      allowedOrigins: [origin],
      approvedAuthState: {
        origins: [
          {
            origin,
            localStorage: [],
            sessionStorage: [{ name: 'token', value: token }],
          },
        ],
      },
    },
    context,
    page,
    randomUUID(),
  );
  const artifact = {
    id: randomUUID(),
    projectId: randomUUID(),
    runId: randomUUID(),
    kind: 'screenshot',
    status: 'available',
    bytes: 1,
    sha256: '0'.repeat(64),
    contentUrl: 'memory://frame-timeout.png',
    redaction: 'masked',
    error: null,
    createdAt: new Date().toISOString(),
    taskId: randomUUID(),
    stepId: null,
    caseId: null,
    snapshotId: null,
  };
  session.recorder.captureScreenshot = async () => artifact;
  try {
    // Mask and restore each have a separate deadline.
    await checkCaptureTimeout(t, session, [2_000, 2_000]);
    hangScreenshotScripts = false;
    assert.equal((await session.captureScreenshot()).id, artifact.id);
  } finally {
    await session.close();
  }
});

test('sessionStorage tokens are registered before private snapshots and auth rrweb is discarded', async () => {
  const token = 'fixture-session-storage-secret-59de';
  const nextToken = 'fixture-session-storage-secret-rotated-22b4';
  const origin = 'https://app.example.test';
  const values = new Map([['access-token', token]]);
  const sessionStorage = {
    get length() {
      return values.size;
    },
    key(index) {
      return [...values.keys()][index] ?? null;
    },
    getItem(name) {
      return values.get(name) ?? null;
    },
    setItem(name, value) {
      values.set(name, value);
    },
  };
  const page = new EventEmitter();
  page.url = () => `${origin}/home`;
  page.isClosed = () => false;
  page.context = () => context;
  page.evaluate = async (callback, input) => {
    const oldWindow = globalThis.window;
    const oldDocument = globalThis.document;
    const oldNodeFilter = globalThis.NodeFilter;
    globalThis.window = { sessionStorage };
    globalThis.document = {
      body: {},
      createTreeWalker: () => ({ nextNode: () => false }),
      querySelectorAll: () => [],
    };
    globalThis.NodeFilter = { SHOW_TEXT: 4 };
    try {
      return await callback(input);
    } finally {
      if (oldWindow === undefined) delete globalThis.window;
      else globalThis.window = oldWindow;
      if (oldDocument === undefined) delete globalThis.document;
      else globalThis.document = oldDocument;
      if (oldNodeFilter === undefined) delete globalThis.NodeFilter;
      else globalThis.NodeFilter = oldNodeFilter;
    }
  };
  const context = new EventEmitter();
  context.pages = () => [page];
  context.exposeBinding = async () => {};
  context.close = async () => {};
  const session = new BrowserSessionImpl(
    randomUUID(),
    { ...ids(), allowedOrigins: [origin], enableRecording: true },
    context,
    page,
    randomUUID(),
  );
  const snapshot = (value) => ({
    snapshotId: randomUUID(),
    pageId: session.activePageId,
    stateVersion: 1,
    displayUrl: `${origin}/home`,
    title: `User ${value}`,
    nodes: [
      {
        nodeId: 'token-display',
        role: 'statictext',
        name: 'Token',
        text: value,
        visible: true,
      },
    ],
    consoleSummary: [],
    networkSummary: [],
  });
  try {
    session.beginPrivateAuthentication();
    assert.equal(
      session.noteSessionStorageMutation(origin, 'access-token', token),
      true,
    );
    session.currentSnapshot = snapshot(token);
    session.addRrwebEvents([
      { timestamp: Date.now(), type: 3, data: { text: token } },
    ]);
    const redacted = await session.getSnapshot();
    assert.equal(JSON.stringify(redacted).includes(token), false);
    assert.equal((await session.getRecording()).events.length, 0);

    // Continue protecting rotated sessionStorage values on later snapshots,
    // even after the private auth port has closed.
    session.endPrivateAuthentication();
    session.currentSnapshot = snapshot(token);
    page.emit('console', {
      type: () => 'log',
      text: () => `session token ${nextToken}`,
    });
    page.emit('request', {
      url: () => `${origin}/api?token=${nextToken}`,
      method: () => 'GET',
      resourceType: () => 'xhr',
    });
    session.executor.execute = async () => {
      values.set('access-token', nextToken);
      session.addRrwebEvents([
        { timestamp: Date.now() + 1000, type: 3, data: { text: nextToken } },
      ]);
      const rotated = snapshot(nextToken);
      return {
        result: { status: 'succeeded', data: rotated },
        snapshot: rotated,
      };
    };
    const result = await session.executeTool({ name: 'observe', args: {} });
    assert.equal(JSON.stringify(result).includes(nextToken), false);
    const recording = JSON.stringify(await session.getRecording());
    assert.equal(recording.includes(token), false);
    assert.equal(recording.includes(nextToken), false);
    assert.equal(
      JSON.stringify(session.recorder.getSnapshotSummaries()).includes(
        nextToken,
      ),
      false,
    );
    const screenshotArtifact = {
      id: randomUUID(),
      projectId: randomUUID(),
      runId: randomUUID(),
      kind: 'screenshot',
      status: 'available',
      bytes: 1,
      sha256: '0'.repeat(64),
      contentUrl: 'memory://screenshot.png',
      redaction: 'masked',
      error: null,
      createdAt: new Date().toISOString(),
      taskId: randomUUID(),
      stepId: null,
      caseId: null,
      snapshotId: null,
    };
    session.recorder.captureScreenshot = async () => screenshotArtifact;
    assert.equal((await session.captureScreenshot()).id, screenshotArtifact.id);
    assert.equal(values.get('access-token'), nextToken);
  } finally {
    await session.close();
  }
});

test('ordinary sessionStorage writes do not suppress normal recording', async () => {
  const value = '1';
  const origin = 'https://app.example.test';
  const values = new Map();
  const sessionStorage = {
    get length() {
      return values.size;
    },
    key(index) {
      return [...values.keys()][index] ?? null;
    },
    getItem(name) {
      return values.get(name) ?? null;
    },
    setItem(name, stored) {
      values.set(name, stored);
    },
  };
  const context = new EventEmitter();
  context.close = async () => {};
  context.pages = () => [page];
  context.exposeBinding = async () => {};
  const page = new EventEmitter();
  page.url = () => `${origin}/home`;
  page.isClosed = () => false;
  page.context = () => context;
  page.evaluate = async (callback, input) => {
    const previous = globalThis.window;
    globalThis.window = { sessionStorage };
    try {
      return await callback(input);
    } finally {
      if (previous === undefined) delete globalThis.window;
      else globalThis.window = previous;
    }
  };
  const session = new BrowserSessionImpl(
    randomUUID(),
    { ...ids(), allowedOrigins: [origin], enableRecording: true },
    context,
    page,
    randomUUID(),
  );
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const snapshot = {
    snapshotId: randomUUID(),
    pageId: session.activePageId,
    stateVersion: 1,
    displayUrl: `${origin}/home`,
    title: `Active tab ${value}`,
    nodes: [],
    consoleSummary: [],
    networkSummary: [],
  };
  session.executor.execute = async () => {
    values.set('activeTab', value);
    page.emit('console', {
      type: () => 'log',
      text: () => `active tab ${value}`,
    });
    const request = {
      url: () => `${origin}/api/items`,
      method: () => 'GET',
      resourceType: () => 'xhr',
    };
    page.emit('request', request);
    page.emit('response', {
      request: () => request,
      url: request.url(),
      status: () => 200,
      ok: () => true,
    });
    session.addRrwebEvents([
      { timestamp: Date.now(), type: 3, data: { text: `active tab ${value}` } },
    ]);
    context.emit('response', {
      request: () => ({
        method: () => 'GET',
        resourceType: () => 'image',
        url: () => `${origin}/logo.svg`,
        redirectedFrom: () => null,
      }),
      url: () => `${origin}/logo.svg`,
      status: () => 200,
      headers: () => ({ 'content-type': 'image/svg+xml' }),
      body: async () => Buffer.from('<svg>public-logo</svg>'),
    });
    started.resolve();
    await finish.promise;
    return {
      result: { status: 'succeeded', data: snapshot },
      snapshot,
    };
  };
  try {
    const pending = session.executeTool({ name: 'observe', args: {} });
    await started.promise;
    const recordingPromise = session.getRecording();
    let recordingPublished = false;
    void recordingPromise.then(() => {
      recordingPublished = true;
    });
    await Promise.resolve();
    assert.equal(recordingPublished, false);
    finish.resolve();
    const result = await pending;
    assert.equal(JSON.stringify(result).includes('Active tab 1'), true);
    const recording = await recordingPromise;
    assert.ok(recording);
    assert.equal(recording.events.length, 1);
    assert.match(JSON.stringify(recording), /active tab 1/);
    assert.ok(
      recording.consoleEntries.some((entry) =>
        entry.text.includes('active tab 1'),
      ),
    );
    assert.ok(
      recording.networkEntries.some((entry) =>
        entry.url.endsWith('/api/items'),
      ),
    );
    assert.ok(
      recording.assets.urls.some((item) => item.url.endsWith('/logo.svg')),
    );
    assert.ok(recording.assets.files.length > 0);
    assert.equal(values.get('activeTab'), '1');
  } finally {
    finish.resolve();
    await session.close();
  }
});

test('closing a private port removes only its own route and refuses retained primitives', async () => {
  const options = ids();
  const page = new EventEmitter();
  page.isClosed = () => false;
  page.url = () => 'https://login.example.test/login';
  const context = new EventEmitter();
  const routes = new Map();
  const unrelated = async () => {};
  routes.set(unrelated, '**/*');
  context.route = async (pattern, handler) => routes.set(handler, pattern);
  context.unroute = async (pattern, handler) => {
    assert.equal(routes.get(handler), pattern);
    routes.delete(handler);
  };
  context.close = async () => {};
  const session = new BrowserSessionImpl(
    randomUUID(),
    options,
    context,
    page,
    randomUUID(),
  );
  const primitives = createTrustedBrowserAuthPrimitives(session, [
    'https://login.example.test',
  ]);
  const port = createPrivateAuthPort({
    binding: {
      sessionId: randomUUID(),
      projectId: options.projectId,
      runId: options.runId,
      taskId: options.taskId,
      contextId: session.id,
      workerId: 'fixture',
      fencingToken: 1,
      contextVersion: 1,
      profileId: randomUUID(),
      profileVersion: 1,
      authEpoch: 1,
      purpose: 'initializer',
      status: 'active',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    },
    primitives,
    allowedOrigins: ['https://login.example.test'],
    gate: { async authorize() {}, async authorizeExport() {} },
  });
  try {
    assert.equal(routes.size, 2);
    await port.close();
    await port.close();
    assert.equal(routes.size, 1);
    assert.ok(routes.has(unrelated));
    assert.equal(session.isClosed, false);
    await assert.rejects(
      primitives.navigate('https://login.example.test/login'),
      (error) => error.code === 'VALIDATION_ERROR',
    );
  } finally {
    await session.close();
  }
});

test('post-login tool results redact snapshots but preserve network arrays and failed captures', async () => {
  const page = new EventEmitter();
  const context = new EventEmitter();
  context.close = async () => {};
  const session = new BrowserSessionImpl(
    randomUUID(),
    ids(),
    context,
    page,
    randomUUID(),
  );
  session.rememberAuthenticationValue(account);
  session.rememberAuthenticationValue(password);
  const snapshot = {
    snapshotId: randomUUID(),
    pageId: session.activePageId,
    stateVersion: 1,
    displayUrl: `https://app.example.test/${account}`,
    title: password,
    nodes: [
      {
        nodeId: 'observed',
        role: 'textbox',
        name: account,
        text: password,
        value: account,
        placeholder: account,
      },
      accountEchoButton(),
    ],
    consoleSummary: [],
    networkSummary: [],
  };
  try {
    for (const name of ['observe', 'navigate', 'capture', 'select_option']) {
      const data =
        name === 'select_option'
          ? { reason: 'Fixture failure', snapshot }
          : snapshot;
      session.executor.execute = async () => ({
        result: { status: 'failed', data },
        snapshot,
      });
      const result = await session.executeTool({ name, args: {} });
      const returned =
        name === 'select_option' ? result.data.snapshot : result.data;
      assertAccountEchoRedacted(returned.nodes[1]);
      assert.ok(!JSON.stringify(result).includes(account));
      assert.ok(!JSON.stringify(result).includes(password));
      assert.equal(returned.snapshotId, snapshot.snapshotId);
    }
    for (const data of [
      [{ url: 'https://app.example.test', summary: 'safe' }],
      { criterionId: 'business', result: 'passed' },
      { kind: 'screenshot', id: randomUUID() },
    ]) {
      session.executor.execute = async () => ({
        result: { status: 'succeeded', data },
        snapshot,
      });
      const result = await session.executeTool({
        name: 'inspect_network',
        args: {},
      });
      assert.equal(
        result.data,
        data,
        'non-snapshot payload must retain its contract',
      );
    }
  } finally {
    await session.close();
  }
});
