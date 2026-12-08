import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import {
  BrowserSessionImpl,
  normalizeMainDocumentOrigin,
  normalizeMainDocumentUrl,
} from '../dist/index.js';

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
    isEditable: async () => state.editable ?? true,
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

test('type_text refuses a read-only or disabled field at once instead of waiting for fill', async (t) => {
  const { execute, target, trace, state, clock } = await fixture(t, 'input');
  state.editable = false;
  const result = await execute({
    name: 'type_text',
    args: { target, text: 'typed' },
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.reasonCode, 'TARGET_DISABLED');
  assert.ok(
    !trace.some(([, event]) => event === 'driver:fill'),
    'fill is never dispatched',
  );
  assert.equal(state.value, '');
  assert.ok(clock.now() < 100, `refused without waiting (${clock.now()} ms)`);
});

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

test('main-document lifecycle retains responseStatus across SPA pushState/replaceState while updating on full navigation and clearing on failure, cross-origin, or tab switch', async (t) => {
  assert.equal(normalizeMainDocumentOrigin('about:blank'), null);
  assert.equal(
    normalizeMainDocumentOrigin('chrome-error://chromewebdata/'),
    null,
  );
  assert.equal(normalizeMainDocumentOrigin('data:text/html,hi'), null);
  assert.equal(
    normalizeMainDocumentOrigin(
      'https://user:pw@fixture.test:8443/app/sub?token=secret#hash',
    ),
    'https://fixture.test:8443',
  );

  const { execute, state, session, page } = await fixture(t);
  const context = page.context();
  const entryUrl = `${scope}/login`;
  const nav = await execute({ name: 'navigate', args: { url: entryUrl } });
  assertSucceeded(nav);
  assert.equal(nav.data.responseStatus, 200);

  // 1. SPA history.pushState / history.replaceState: framenavigated on same origin
  //    without a main-frame navigation request/response retains 200.
  state.effect = () => {
    state.url = `${scope}/warRoom/application/task?page=2&sort=desc`;
    page.emit('framenavigated', page.mainFrame());
  };
  const afterPush = await execute({
    name: 'click',
    args: {
      target: {
        snapshotId: nav.data.snapshotId,
        pageId: nav.data.pageId,
        nodeId: 'testid_surface',
      },
    },
  });
  assertSucceeded(afterPush);
  assert.equal(
    afterPush.data.displayUrl,
    `${scope}/warRoom/application/task?page=2&sort=desc`,
  );
  assert.equal(afterPush.data.responseStatus, 200);

  state.effect = () => {
    state.url = `${scope}/warRoom/application/task/detail/42?tab=logs`;
    page.emit('framenavigated', page.mainFrame());
  };
  const afterReplace = await execute({
    name: 'click',
    args: {
      target: {
        snapshotId: afterPush.data.snapshotId,
        pageId: afterPush.data.pageId,
        nodeId: 'testid_surface',
      },
    },
  });
  assertSucceeded(afterReplace);
  assert.equal(afterReplace.data.responseStatus, 200);
  state.effect = () => {};

  const freshAfterSpa = await session.getSnapshot({ forceFresh: true });
  assert.equal(freshAfterSpa.responseStatus, 200);

  // 2. Subframe navigation & non-navigation subresource 500/failure never clobber main-document 200.
  const subFrame = { url: () => `${origin}/iframe-404` };
  const subNavReq = {
    method: () => 'GET',
    url: () => `${origin}/iframe-404`,
    isNavigationRequest: () => true,
    frame: () => subFrame,
  };
  page.emit('request', subNavReq);
  page.emit('requestfailed', subNavReq);
  page.emit('framenavigated', subFrame);
  const xhrReq = {
    method: () => 'GET',
    url: () => `${origin}/api/boom`,
    isNavigationRequest: () => false,
    frame: () => page.mainFrame(),
  };
  page.emit('response', {
    url: () => `${origin}/api/boom`,
    status: () => 500,
    frame: () => page.mainFrame(),
    request: () => xhrReq,
  });
  page.emit('requestfailed', xhrReq);
  const afterSubNoise = await execute({
    name: 'observe',
    args: { pageId: nav.data.pageId },
  });
  assertSucceeded(afterSubNoise);
  assert.equal(afterSubNoise.data.responseStatus, 200);

  // 3. Real full-page navigation (request -> response -> framenavigated) updates status to 404,
  //    and a same-URL reload updates 404 -> 500.
  const real404Url = `${scope}/missing`;
  const req404 = {
    method: () => 'GET',
    url: () => real404Url,
    isNavigationRequest: () => true,
    frame: () => page.mainFrame(),
  };
  page.emit('request', req404);
  assert.equal(
    (await session.getSnapshot({ forceFresh: true })).responseStatus,
    200,
    'until the new document commits, the shown document keeps its status',
  );
  state.url = real404Url;
  page.emit('response', {
    url: () => real404Url,
    status: () => 404,
    frame: () => page.mainFrame(),
    request: () => req404,
  });
  page.emit('framenavigated', page.mainFrame());
  assert.equal(
    (await session.getSnapshot({ forceFresh: true })).responseStatus,
    404,
  );

  // Stale superseded requestfailed must not overwrite a newer navigation's response.
  const reqSuperseded = {
    method: () => 'GET',
    url: () => `${scope}/slow`,
    isNavigationRequest: () => true,
    frame: () => page.mainFrame(),
  };
  const reqReload500 = {
    method: () => 'GET',
    url: () => real404Url,
    isNavigationRequest: () => true,
    frame: () => page.mainFrame(),
  };
  page.emit('request', reqSuperseded);
  page.emit('request', reqReload500);
  page.emit('response', {
    url: () => real404Url,
    status: () => 500,
    frame: () => page.mainFrame(),
    request: () => reqReload500,
  });
  page.emit('requestfailed', reqSuperseded);
  page.emit('framenavigated', page.mainFrame());
  assert.equal(
    (await session.getSnapshot({ forceFresh: true })).responseStatus,
    500,
  );

  // 4. A main-frame navigation that commits no new document keeps the shown
  //    document's status: an aborted request (download), a 204 answer, and a
  //    download whose response arrives before the abort.
  const reqFail = {
    method: () => 'GET',
    url: () => `${scope}/reset`,
    isNavigationRequest: () => true,
    frame: () => page.mainFrame(),
  };
  page.emit('request', reqFail);
  page.emit('requestfailed', reqFail);
  const obsAfterReqFailed = await execute({
    name: 'observe',
    args: { pageId: nav.data.pageId },
  });
  assertSucceeded(obsAfterReqFailed);
  assert.equal(obsAfterReqFailed.data.responseStatus, 500);
  const req204 = {
    method: () => 'GET',
    url: () => `${scope}/no-content`,
    isNavigationRequest: () => true,
    frame: () => page.mainFrame(),
  };
  page.emit('request', req204);
  page.emit('response', {
    url: () => `${scope}/no-content`,
    status: () => 204,
    frame: () => page.mainFrame(),
    request: () => req204,
  });
  assert.equal(
    (await session.getSnapshot({ forceFresh: true })).responseStatus,
    500,
  );
  const reqDownload = {
    method: () => 'GET',
    url: () => `${scope}/export.bin`,
    isNavigationRequest: () => true,
    frame: () => page.mainFrame(),
  };
  page.emit('request', reqDownload);
  page.emit('response', {
    url: () => `${scope}/export.bin`,
    status: () => 200,
    frame: () => page.mainFrame(),
    request: () => reqDownload,
  });
  page.emit('requestfailed', reqDownload);
  assert.equal(
    (await session.getSnapshot({ forceFresh: true })).responseStatus,
    500,
  );
  // A failure that shows Chromium's error page clears the status.
  const reqReset = {
    method: () => 'GET',
    url: () => `${scope}/reset`,
    isNavigationRequest: () => true,
    frame: () => page.mainFrame(),
  };
  page.emit('request', reqReset);
  page.emit('requestfailed', reqReset);
  const shownUrl = state.url;
  state.url = 'chrome-error://chromewebdata/';
  page.emit('framenavigated', page.mainFrame());
  state.url = shownUrl;
  assert.equal(
    (await session.getSnapshot({ forceFresh: true })).responseStatus,
    null,
  );

  // 5. Failed navigate tool (page.goto throws while URL stays on old page) clears status without resurrecting 200.
  const navOk = await execute({ name: 'navigate', args: { url: entryUrl } });
  assertSucceeded(navOk);
  assert.equal(navOk.data.responseStatus, 200);
  const origGoto = page.goto;
  page.goto = async () => {
    throw new Error('net::ERR_CONNECTION_REFUSED');
  };
  const navFailed = await execute({
    name: 'navigate',
    args: { url: `${scope}/dead` },
  });
  page.goto = origGoto;
  assert.equal(navFailed.status, 'failed');
  assert.equal(
    (await session.getSnapshot({ forceFresh: true })).responseStatus,
    null,
  );
  const obsAfterGotoFail = await execute({
    name: 'observe',
    args: { pageId: navOk.data.pageId },
  });
  assertSucceeded(obsAfterGotoFail);
  assert.equal(obsAfterGotoFail.data.responseStatus, null);

  // 6. Cross-origin jump without matching response clears status; chrome-error:// clears status.
  const navAgain = await execute({ name: 'navigate', args: { url: entryUrl } });
  assertSucceeded(navAgain);
  assert.equal(navAgain.data.responseStatus, 200);
  state.url = 'https://other-origin.test/landing';
  page.emit('framenavigated', page.mainFrame());
  assert.equal(
    (await session.getSnapshot({ forceFresh: true })).responseStatus,
    null,
  );

  // 7. Tab isolation: a new tab emitted on context tracks status independently and never borrows tab 1's 200.
  state.url = entryUrl;
  const navTab1 = await execute({ name: 'navigate', args: { url: entryUrl } });
  assertSucceeded(navTab1);
  assert.equal(navTab1.data.responseStatus, 200);

  let tab2Url = `${scope}/popup`;
  const tab2Frame = {
    url: () => tab2Url,
    page: () => tab2Page,
    isDetached: () => false,
    evaluateHandle: async () => ({
      evaluate: async () => ({
        results: [],
        truncated: false,
        byNodeId: new Map(),
      }),
      dispose: async () => {},
    }),
  };
  const tab2Page = Object.assign(new EventEmitter(), {
    url: () => tab2Url,
    context: () => context,
    title: async () => 'Popup',
    viewportSize: () => null,
    frames: () => [tab2Frame],
    mainFrame: () => tab2Frame,
  });
  context.emit('page', tab2Page);
  const tab2Id = session.getPageId(tab2Page);
  assert.ok(tab2Id && tab2Id !== navTab1.data.pageId);
  const tab2Unrecorded = await execute({
    name: 'observe',
    args: { pageId: tab2Id },
  });
  assertSucceeded(tab2Unrecorded);
  assert.equal(
    tab2Unrecorded.data.responseStatus,
    null,
    'second tab must not borrow first tab status',
  );
  // First tab still retains 200!
  const tab1Still200 = await execute({
    name: 'observe',
    args: { pageId: navTab1.data.pageId },
  });
  assertSucceeded(tab1Still200);
  assert.equal(tab1Still200.data.responseStatus, 200);
  // Second tab gets its own 404 without affecting first tab.
  const tab2Req = {
    method: () => 'GET',
    url: () => tab2Url,
    isNavigationRequest: () => true,
    frame: () => tab2Frame,
  };
  tab2Page.emit('request', tab2Req);
  tab2Page.emit('response', {
    url: () => tab2Url,
    status: () => 404,
    frame: () => tab2Frame,
    request: () => tab2Req,
  });
  tab2Page.emit('framenavigated', tab2Frame);
  tab2Url = `${scope}/popup/step-2`;
  tab2Page.emit('framenavigated', tab2Frame);
  const tab2Observed = await execute({
    name: 'observe',
    args: { pageId: tab2Id },
  });
  assertSucceeded(tab2Observed);
  assert.equal(tab2Observed.data.responseStatus, 404);
  const tab1AfterTab2 = await execute({
    name: 'observe',
    args: { pageId: navTab1.data.pageId },
  });
  assertSucceeded(tab1AfterTab2);
  assert.equal(tab1AfterTab2.data.responseStatus, 200);
});
