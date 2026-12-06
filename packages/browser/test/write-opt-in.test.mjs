import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { BrowserSessionImpl, normalizeMainDocumentUrl } from '../dist/index.js';

const origin = 'https://fixture.test';
const scope = `${origin}/approved`;
const chosen = 'Chosen';
const actionTimeout = { timeout: 15000 };

// Drive both the waiter's timers and custom-select's node:timers/promises
// polling. Time only advances between turns (including promise continuations).
// No wall-clock duration assertions, network sockets or Chromium.
function virtualClock(t) {
  const epoch = 1_000_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: epoch });
  syncBuiltinESMExports();
  const now = () => Date.now() - epoch;
  t.mock.method(performance, 'now', now);
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  return {
    now,
    tick: (ms) => t.mock.timers.tick(ms),
    async run(operation) {
      let done = false;
      void operation.then(
        () => (done = true),
        () => (done = true),
      );
      for (let ms = 0; ms <= 9000; ms += 25) {
        // Let every timer's continuations schedule their next waits before
        // advancing. The driver delays, DOM polls, and option polls are all
        // multiples of 25 ms.
        await new Promise(setImmediate);
        if (done) return operation;
        t.mock.timers.tick(25);
      }
      assert.fail('tool did not complete within 9000 virtual ms');
    },
  };
}

// Page/Frame/JSHandle protocol double like write-lifecycle.test.mjs. Keep the
// real BrowserSession, executor, resolver, waiter and selectCustomOption; only
// the browser-side DOM probes and driver commands are synthesized.
async function fixture(t, tag = 'button') {
  const clock = virtualClock(t);
  const trace = [];
  const mark = (event, ...args) => trace.push([clock.now(), event, ...args]);
  const context = new EventEmitter();
  context.close = async () => context.emit('close');
  const state = {
    url: scope,
    value: tag === 'button' ? undefined : '',
    effect() {},
    finishedRequests: 0,
  };
  const dispatch = async (primitive, ...args) => {
    mark(`driver:${primitive}`, ...args);
    await state.effect(primitive);
  };
  const element = {
    isConnected: true,
    get localName() {
      mark('select.probe');
      state.onNativeProbe?.();
      return tag;
    },
    tagName: tag.toUpperCase(),
    closest: () => null,
    matches: () => false,
    getAttribute: () => null,
  };
  const option = { closest: () => null, getAttribute: () => null };
  class Handle {
    constructor(value) {
      this.value = value;
    }
    async evaluate(fn, arg) {
      return fn(this.value, arg instanceof Handle ? arg.value : arg);
    }
    async evaluateHandle(fn, arg) {
      return new Handle(await this.evaluate(fn, arg));
    }
    asElement() {
      return this.value === element
        ? surface
        : this.value === option
          ? choice
          : null;
    }
    async dispose() {}
  }
  let opened = false;
  const choice = Object.assign(new Handle(option), {
    async click(options) {
      await dispatch('choose', options);
      state.value = chosen;
      mark('value.applied', state.value);
      state.afterChoice?.();
    },
  });
  const surface = Object.assign(new Handle(element), {
    isEnabled: async () => true,
    isVisible: async () => true,
    getAttribute: async () => null,
    async click(options) {
      await dispatch(tag === 'custom' ? 'open' : 'click', options);
      if (tag === 'custom') {
        opened = true;
        state.structuralAt = clock.now();
      }
    },
    async fill(text, options) {
      await dispatch('fill', text, options);
      state.value = text;
    },
    press: (key, options) => dispatch('press', key, options),
    async selectOption(value, options) {
      await dispatch('selectOption', value, options);
      state.value = value;
    },
  });
  if (tag === 'custom') {
    surface.evaluateHandle = async () =>
      new Handle({
        alreadyOpen: false,
        trigger: element,
        inspectClick: () => ({
          kind: 'safe',
          target: { role: 'combobox', name: 'Choice', text: '' },
        }),
        guardClick: () => ({ outcome: () => null, stop() {} }),
        findOption: () =>
          opened ? { kind: 'found', element: option } : { kind: 'no_popup' },
        applied() {
          mark('value.verify', state.value);
          return state.value === chosen;
        },
      });
  }
  const node = {
    nodeId: 'testid_surface',
    frameId: 'main',
    role: {
      button: 'button',
      input: 'textbox',
      select: 'combobox',
      custom: 'combobox',
    }[tag],
    name: 'Filter',
    text: '',
    visible: true,
    enabled: true,
    bounds: { left: 0, top: 0, width: 30, height: 20 },
  };
  const locator = () => ({
    evaluateAll: async (fn) => fn([element], element),
    count: async () => 1,
  });
  const frame = {
    url: () => state.url,
    page: () => page,
    isDetached: () => false,
    locator,
    getByRole: locator,
    getByLabel: locator,
    getByPlaceholder: locator,
    async evaluateHandle(_fn, args) {
      return new Handle(
        args
          ? {
              results: [
                {
                  ...node,
                  ...(state.value !== undefined ? { value: state.value } : {}),
                },
              ],
              truncated: false,
              byNodeId: new Map([[node.nodeId, element]]),
            }
          : { changed: () => false, enterButton: () => null, stop() {} },
      );
    },
  };
  const page = Object.assign(new EventEmitter(), {
    url: () => state.url,
    context: () => context,
    title: async () => {
      mark('snapshot');
      return 'Filter results';
    },
    viewportSize: () => null,
    frames: () => [frame],
    mainFrame: () => frame,
    isClosed: () => false,
    async evaluateHandle() {
      mark('probe.install');
      state.onDomInstalled?.();
      return Object.assign(
        new Handle({
          state() {
            if (state.probeLost) throw new Error('DOM observer detached');
            return {
              structural: state.structuralAt === undefined ? 0 : 1,
              lastAt: state.structuralAt ?? 0,
              now: clock.now(),
              sameDocument: true,
            };
          },
          stop: () => mark('probe.stop'),
        }),
        { dispose: async () => mark('probe.dispose') },
      );
    },
    async evaluate(fn, handle) {
      return fn(handle.value);
    },
    async goto(url, options) {
      await dispatch('goto', url, options);
      state.url = url;
      return { status: () => 200 };
    },
    mouse: { wheel: (x, y) => dispatch('wheel', x, y) },
  });
  context.pages = () => [page];
  const emitRequestEvent = (name, value) => {
    context.emit(name, value);
    page.emit(name, value);
  };
  // A request may receive response headers long before its body finishes.
  const request = ({
    method = 'POST',
    headersAfter = 0,
    finishAfter = null,
  } = {}) => {
    let resolveResponse;
    const responsePromise = new Promise((resolve) => {
      resolveResponse = resolve;
    });
    const req = {
      method: () => method,
      url: () => `${scope}/filter`,
      resourceType: () => 'fetch',
      redirectedFrom: () => null,
      isNavigationRequest: () => false,
      frame: () => frame,
      response() {
        mark('request.response');
        return responsePromise;
      },
    };
    mark('request', method);
    emitRequestEvent('request', req);
    const headers = () => {
      mark('response');
      const response = {
        url: req.url,
        request: () => req,
        status: () => 200,
        ok: () => true,
      };
      resolveResponse(response);
      emitRequestEvent('response', response);
    };
    if (headersAfter === 0) headers();
    else if (headersAfter !== null) setTimeout(headers, headersAfter);
    if (finishAfter !== null)
      setTimeout(() => {
        mark('requestfinished');
        state.finishedRequests++;
        emitRequestEvent('requestfinished', req);
      }, finishAfter);
  };
  const session = new BrowserSessionImpl(
    randomUUID(),
    {
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      mode: 'approved_workflows',
      allowedOrigins: [origin],
      writeScope: [scope],
    },
    context,
    page,
    randomUUID(),
  );
  t.after(() => session.close());
  // Trace the genuine waiters, with their original options and result shapes.
  // A call to either new writer-only method will also be visible in the trace.
  const waiter = session.waiter;
  function traceWait(name, watch) {
    return {
      ...watch,
      ...(watch.settle && {
        async settle(signal) {
          mark(`${name}.settle`);
          const result = await watch.settle(signal);
          mark(`${name}.settled`, ...(result === undefined ? [] : [result]));
          return result;
        },
      }),
      stop() {
        mark(`${name}.stop`);
        return watch.stop();
      },
    };
  }
  for (const name of [
    'beginNetworkSettle',
    'watchNetwork',
    'beginDomSettle',
    'watchWriteNetwork',
    'beginWriteDomSettle',
  ]) {
    // The ordinary-path assertions can also run on HEAD, which had no
    // write-only waiters. Never stub them as part of the legacy path.
    const original = waiter[name];
    if (!original) continue;
    t.mock.method(waiter, name, (targetPage, options) => {
      mark(
        name,
        ...(options
          ? [options.network ? { ...options, network: true } : options]
          : []),
      );
      const watch = original.call(waiter, targetPage, options);
      return watch instanceof Promise
        ? watch.then((result) => traceWait(name, result))
        : traceWait(name, watch);
    });
  }
  const listenerCounts = () =>
    [page, context].map((emitter) =>
      Object.fromEntries(
        emitter.eventNames().map((name) => [name, emitter.listenerCount(name)]),
      ),
    );
  const originalListeners = listenerCounts();
  const before = await session.getSnapshot();
  const target = {
    snapshotId: before.snapshotId,
    pageId: before.pageId,
    nodeId: node.nodeId,
  };
  trace.length = 0;
  const execute = async (call, signal) => {
    // No onWritePhase, even in an approved_workflows browser. Ordinary
    // actions must not become writes merely because they dispatch input.
    const result = await clock.run(session.executeTool(call, { signal }));
    assert.deepEqual(
      listenerCounts(),
      originalListeners,
      'wait listeners are released',
    );
    return result;
  };
  return {
    clock,
    state,
    trace,
    request,
    execute,
    target,
    before,
    session,
    page,
  };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const domBegin = (at = 0, options = []) => [
  [at, 'beginDomSettle', ...options],
  [at, 'probe.install'],
];
const domSettled = (at, stable, waitedMs) => [
  [at, 'probe.stop'],
  [at, 'beginDomSettle.settled', { stable, waitedMs }],
];
const domStop = (at) => [
  [at, 'beginDomSettle.stop'],
  [at, 'probe.dispose'],
];
const assertSucceeded = (result, detail) => {
  assert.equal(
    result.status,
    'succeeded',
    detail ?? result.reasonCode ?? undefined,
  );
  assert.equal(result.reasonCode, null);
  assert.equal(result.data.settled, undefined);
  assert.ok(result.actionId);
};

// HEAD's click waits for the first non-read response, not the full body.
// Without a request it only waits the grace; with an absent response it caps
// the legacy network segment at 2500 + 250 ms before the original DOM wait.
for (const [label, headersAfter, networkMs, requestTrace] of [
  ['no request', undefined, 250, []],
  [
    'headers before body completion',
    400,
    650,
    [
      [0, 'request', 'POST'],
      [0, 'request.response'],
    ],
  ],
  [
    'response timeout',
    null,
    2750,
    [
      [0, 'request', 'POST'],
      [0, 'request.response'],
    ],
  ],
]) {
  test(`ordinary click retains its legacy network/DOM schedule: ${label}`, async (t) => {
    const { execute, target, trace, state, request } = await fixture(t);
    if (headersAfter !== undefined)
      state.effect = () =>
        request({
          headersAfter,
          finishAfter: headersAfter === null ? null : 4000,
        });
    const result = await execute({ name: 'click', args: { target } });
    assertSucceeded(result);
    const end = networkMs + 300;
    assert.deepEqual(trace, [
      [0, 'beginNetworkSettle'],
      ...domBegin(),
      [0, 'driver:click', actionTimeout],
      ...requestTrace,
      [0, 'beginNetworkSettle.settle'],
      ...(headersAfter === 400 ? [[400, 'response']] : []),
      [networkMs, 'beginNetworkSettle.settled'],
      [networkMs, 'beginDomSettle.settle'],
      ...domSettled(end, true, 300),
      [end, 'beginNetworkSettle.stop'],
      ...domStop(end),
      [end, 'snapshot'],
    ]);
    assert.equal(state.finishedRequests, 0);
  });
}

const domOnly = [
  [
    'type_text',
    'input',
    { text: 'typed' },
    ['driver:fill', 'typed', actionTimeout],
    'typed',
  ],
  [
    'select_option',
    'select',
    { value: chosen },
    ['driver:selectOption', chosen, actionTimeout],
    chosen,
  ],
  ['press', 'input', { key: 'Tab' }, ['driver:press', 'Tab', actionTimeout]],
  [
    'press',
    'button',
    { key: 'Enter' },
    ['driver:press', 'Enter', actionTimeout],
  ],
];
for (const [name, tag, args, driver, value] of domOnly) {
  test(`ordinary ${name} (${tag}) uses only its legacy DOM wait even during a slow request`, async (t) => {
    const { execute, target, trace, state, request } = await fixture(t, tag);
    state.effect = () => request({ finishAfter: 5000 });
    const result = await execute({ name, args: { target, ...args } });
    assertSucceeded(result);
    if (value !== undefined) assert.equal(result.data.nodes[0].value, value);
    assert.deepEqual(trace, [
      ...domBegin(),
      ...(tag === 'select' ? [[0, 'select.probe']] : []),
      [0, ...driver],
      [0, 'request', 'POST'],
      [0, 'response'],
      [0, 'beginDomSettle.settle'],
      ...domSettled(300, true, 300),
      // select_option captures inside its compound verification scope.
      ...(tag === 'select'
        ? [[300, 'snapshot'], ...domStop(300)]
        : [...domStop(300), [300, 'snapshot']]),
    ]);
    assert.equal(state.finishedRequests, 0);
  });
}

test('slow custom-select keeps the 6500 ms selection budget for verifying the value, not waiting for a write', async (t) => {
  const { execute, target, trace, state, clock, request } = await fixture(
    t,
    'custom',
  );
  // Both driver calls complete within their own 2000 ms timeout. The
  // selected value is visible at 3850 ms but its request finishes at 6100 ms.
  // Serializing a write-completion wait here could consume the remaining
  // value verification budget (6500 ms) before its 250 ms stability check.
  state.effect = (primitive) => pause(primitive === 'open' ? 1900 : 1950);
  state.afterChoice = () => request({ finishAfter: 2250 });
  const result = await execute({
    name: 'select_option',
    args: { target, value: chosen },
  });
  assertSucceeded(
    result,
    `${result.reasonCode ?? 'ok'} at ${clock.now()} virtual ms`,
  );
  assert.equal(result.data.nodes[0].value, chosen);
  assert.deepEqual(trace, [
    ...domBegin(),
    [0, 'select.probe'],
    [0, 'driver:open', { timeout: 2000 }],
    [1900, 'driver:choose', { timeout: 2000 }],
    [3850, 'value.applied', chosen],
    [3850, 'request', 'POST'],
    [3850, 'response'],
    [3850, 'beginDomSettle.settle'],
    ...domSettled(3850, true, 0),
    ...[3850, 3925, 4000, 4075, 4150].map((at) => [at, 'value.verify', chosen]),
    [4150, 'snapshot'],
    [4150, 'value.verify', chosen],
    ...domStop(4150),
  ]);
  assert.equal(clock.now(), 4150);
  assert.equal(state.finishedRequests, 0);
  clock.tick(6100 - clock.now());
  assert.equal(state.finishedRequests, 1);
  assert.deepEqual(trace.at(-1), [6100, 'requestfinished']);
});

test('ordinary navigation retains its bootstrap network observation and post-navigation DOM wait', async (t) => {
  const { execute, trace, state, request } = await fixture(t);
  const url = `${scope}/results`;
  state.effect = async () => {
    request({ method: 'GET', headersAfter: 100, finishAfter: 600 });
    await pause(100);
  };
  const result = await execute({ name: 'navigate', args: { url } });
  assertSucceeded(result);
  assert.equal(result.data.displayUrl, url);
  assert.equal(result.data.responseStatus, 200);
  assert.deepEqual(trace, [
    [0, 'watchNetwork'],
    [0, 'driver:goto', url, { waitUntil: 'domcontentloaded', timeout: 30000 }],
    [0, 'request', 'GET'],
    [100, 'response'],
    ...domBegin(100, [{ quietMs: 300, maxMs: 3000, network: true }]),
    [100, 'beginDomSettle.settle'],
    [600, 'requestfinished'],
    ...domSettled(900, true, 800),
    ...domStop(900),
    [900, 'watchNetwork.stop'],
    [900, 'snapshot'],
  ]);
});

test('ordinary scroll returns its snapshot with no settle delay', async (t) => {
  const { execute, trace, target } = await fixture(t);
  assertSucceeded(
    await execute({
      name: 'scroll',
      args: { pageId: target.pageId, direction: 'down', pixels: 120 },
    }),
  );
  assert.deepEqual(trace, [
    [0, 'driver:wheel', 0, 120],
    [0, 'snapshot'],
  ]);
});

test('ordinary click preserves the lost DOM probe fallback (no re-arm)', async (t) => {
  const { execute, trace, target, state } = await fixture(t);
  state.effect = () => {
    state.probeLost = true;
  };
  assertSucceeded(await execute({ name: 'click', args: { target } }));
  assert.deepEqual(trace, [
    [0, 'beginNetworkSettle'],
    ...domBegin(),
    [0, 'driver:click', actionTimeout],
    [0, 'beginNetworkSettle.settle'],
    [250, 'beginNetworkSettle.settled'],
    [250, 'beginDomSettle.settle'],
    ...domSettled(250, true, 0),
    [250, 'beginNetworkSettle.stop'],
    ...domStop(250),
    [250, 'snapshot'],
  ]);
});

for (const [name, tag, args] of [
  ['click', 'button', {}],
  ...domOnly,
  ['select_option', 'custom', { value: chosen }],
]) {
  test(`ordinary ${name} (${tag}) honours cancellation before dispatch and releases the legacy waiters`, async (t) => {
    const { execute, trace, target, state, before } = await fixture(t, tag);
    const call = { name, args: { target, ...args } };
    const controller = new AbortController();
    state.onDomInstalled = () => controller.abort();
    const result = await execute(call, controller.signal);
    assert.equal(result.status, 'cancelled');
    assert.equal(result.reasonCode, 'USER_CANCELLED');
    assert.ok(result.actionId);
    assert.equal(result.data.snapshotId, before.snapshotId);
    assert.deepEqual(trace, [
      ...(name === 'click' ? [[0, 'beginNetworkSettle']] : []),
      ...domBegin(),
      ...(name === 'click' ? [[0, 'beginNetworkSettle.stop']] : []),
      [0, 'beginDomSettle.stop'],
      [0, 'probe.stop'],
      [0, 'probe.dispose'],
    ]);

    trace.length = 0;
    const alreadyCancelled = await execute(call, controller.signal);
    assert.equal(alreadyCancelled.status, 'cancelled');
    assert.equal(alreadyCancelled.reasonCode, 'USER_CANCELLED');
    assert.equal(alreadyCancelled.actionId, null);
    assert.equal(alreadyCancelled.data.snapshotId, before.snapshotId);
    assert.deepEqual(trace, []);
  });
}

test('ordinary native-select retains its historical cancellation boundary during the native type probe', async (t) => {
  const { execute, trace, target, state } = await fixture(t, 'select');
  const controller = new AbortController();
  state.onNativeProbe = () => controller.abort();
  const result = await execute(
    { name: 'select_option', args: { target, value: chosen } },
    controller.signal,
  );
  // HEAD checks cancellation before the async native probe. A signal raised
  // inside that probe could still reach selectOption; it returned cancelled
  // with a fresh unsettled snapshot. Keep that compatibility boundary here.
  assert.equal(result.status, 'cancelled');
  assert.equal(result.reasonCode, 'USER_CANCELLED');
  assert.equal(result.data.settled, false);
  assert.equal(result.data.nodes[0].value, chosen);
  assert.deepEqual(trace, [
    ...domBegin(),
    [0, 'select.probe'],
    [0, 'driver:selectOption', chosen, actionTimeout],
    [0, 'beginDomSettle.settle'],
    ...domSettled(0, false, 0),
    [0, 'snapshot'],
    ...domStop(0),
  ]);
});

test('ordinary click cancellation during the legacy response wait preserves its timing and envelope', async (t) => {
  const { execute, trace, target, state, request, clock } = await fixture(t);
  const controller = new AbortController();
  state.effect = () => {
    request({ headersAfter: 400 });
    setTimeout(() => {
      trace.push([clock.now(), 'cancel']);
      controller.abort();
    }, 300);
  };
  const result = await execute(
    { name: 'click', args: { target } },
    controller.signal,
  );
  assert.equal(result.status, 'cancelled');
  assert.equal(result.reasonCode, 'USER_CANCELLED');
  assert.ok(result.actionId);
  assert.equal(result.data.settled, false);
  assert.deepEqual(trace, [
    [0, 'beginNetworkSettle'],
    ...domBegin(),
    [0, 'driver:click', actionTimeout],
    [0, 'request', 'POST'],
    [0, 'request.response'],
    [0, 'beginNetworkSettle.settle'],
    [300, 'cancel'],
    [400, 'response'],
    [400, 'beginNetworkSettle.settled'],
    [400, 'beginDomSettle.settle'],
    ...domSettled(400, false, 0),
    [400, 'beginNetworkSettle.stop'],
    ...domStop(400),
    [400, 'snapshot'],
  ]);
});

test('same-document snapshots inherit the latest main-document responseStatus across observe, click, scroll, hash changes, and forceFresh', async (t) => {
  assert.equal(normalizeMainDocumentUrl('about:blank'), null);
  assert.equal(normalizeMainDocumentUrl('data:text/html,hi'), null);
  assert.equal(
    normalizeMainDocumentUrl('https://user:pw@fixture.test/app?page=1#tab-2'),
    'https://fixture.test/app?page=1',
  );
  assert.equal(
    normalizeMainDocumentUrl('https://fixture.test/app?token=secret-1#hash'),
    'https://fixture.test/app?token=%5Bredacted%5D',
  );

  const { execute, state, session, page } = await fixture(t);
  const url = `${scope}/results`;
  const nav = await execute({ name: 'navigate', args: { url } });
  assertSucceeded(nav);
  assert.equal(nav.data.responseStatus, 200);

  // Hash-only SPA route change keeps the same normalized document URL.
  state.url = `${url}#drawer-open`;
  const observed = await execute({
    name: 'observe',
    args: { pageId: nav.data.pageId },
  });
  assertSucceeded(observed);
  assert.equal(observed.data.responseStatus, 200);

  const clicked = await execute({
    name: 'click',
    args: {
      target: {
        snapshotId: observed.data.snapshotId,
        pageId: observed.data.pageId,
        nodeId: 'testid_surface',
      },
    },
  });
  assertSucceeded(clicked);
  assert.equal(clicked.data.responseStatus, 200);

  const scrolled = await execute({
    name: 'scroll',
    args: { pageId: clicked.data.pageId, direction: 'down', pixels: 120 },
  });
  assertSucceeded(scrolled);
  assert.equal(scrolled.data.responseStatus, 200);

  const fresh = await session.getSnapshot({ forceFresh: true });
  assert.equal(fresh.responseStatus, 200);

  // Main-frame document response from a link click updates the tracked status.
  const nextUrl = `${scope}/created`;
  state.effect = () => {
    state.url = nextUrl;
    const navReq = {
      method: () => 'GET',
      url: () => nextUrl,
      resourceType: () => 'document',
      isNavigationRequest: () => true,
      frame: () => page.mainFrame(),
    };
    page.emit('response', {
      url: () => nextUrl,
      status: () => 201,
      ok: () => true,
      frame: () => page.mainFrame(),
      request: () => navReq,
    });
    page.emit('framenavigated', page.mainFrame());
  };
  const afterLinkClick = await execute({
    name: 'click',
    args: {
      target: {
        snapshotId: fresh.snapshotId,
        pageId: fresh.pageId,
        nodeId: 'testid_surface',
      },
    },
  });
  assertSucceeded(afterLinkClick);
  assert.equal(afterLinkClick.data.responseStatus, 201);
  state.effect = () => {};

  // Navigating to an unrecorded non-HTTP document resets responseStatus to null.
  state.url = 'about:blank';
  page.emit('framenavigated', page.mainFrame());
  const blankSnap = await session.getSnapshot({ forceFresh: true });
  assert.equal(blankSnap.responseStatus, null);
});
