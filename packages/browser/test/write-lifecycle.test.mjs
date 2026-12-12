import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { BrowserSessionImpl, snapshotFrameUnchanged } from '../dist/index.js';

const origin = 'https://fixture.test';

function httpRequest(
  page,
  {
    method = 'POST',
    url = `${origin}/approved/save`,
    navigation = false,
    redirectedFrom = null,
    requestFrame = () => page.mainFrame(),
    pageEvents = true,
  } = {},
) {
  let response = null;
  const emit = (event, value) => {
    page.context().emit(event, value);
    if (pageEvents) page.emit(event, value);
  };
  const request = {
    url: () => url,
    method: () => method,
    isNavigationRequest: () => navigation,
    redirectedFrom: () => redirectedFrom,
    frame: requestFrame,
    response: async () => response,
    resourceType: () => (navigation ? 'document' : 'fetch'),
    failure: () => ({ errorText: 'disconnected' }),
  };
  emit('request', request);
  return {
    request,
    headers(status) {
      response = {
        url: request.url,
        request: () => request,
        status: () => status,
        ok: () => status < 400,
      };
      emit('response', response);
    },
    finish: () => emit('requestfinished', request),
    fail: () => emit('requestfailed', request),
  };
}

async function fixture(t, tag = 'button') {
  const scope = `${origin}/approved`;
  const context = new EventEmitter();
  const pages = [];
  let closed = false;
  context.pages = () => pages;
  context.isClosed = () => closed;
  context.close = async () => {
    closed = true;
    context.emit('close');
  };
  const events = [];
  const state = {
    url: scope,
    document: 0,
    domProbes: 0,
    stoppedProbes: [],
    disposedProbes: [],
    effect() {},
    title: async () => 'Workflow',
  };
  const dispatch = (primitive, ...args) => {
    events.push(`driver:${primitive}`);
    return state.effect(primitive, ...args);
  };
  const element = {
    isConnected: true,
    localName: tag,
    tagName: tag.toUpperCase(),
    closest: () => null,
    matches: () => false,
    getAttribute: (name) => (name === 'href' ? (state.href ?? null) : null),
  };
  const option = { ...element, localName: 'li' };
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
  let applied = false;
  const choice = Object.assign(new Handle(option), {
    async click() {
      applied = true;
      await dispatch('choose');
    },
  });
  const surface = Object.assign(new Handle(element), {
    isEnabled: async () => true,
    isVisible: async () => true,
    getAttribute: async (name) => element.getAttribute(name),
    async click() {
      opened = true;
      return dispatch(tag === 'custom' ? 'open' : 'click');
    },
    fill: async (text) => dispatch('fill', text),
    press: async (key) => dispatch('element.press', key),
    selectOption: async (value) => dispatch('selectOption', value),
    hover: async () => dispatch('hover'),
  });
  if (tag === 'custom') {
    // Protocol double; custom-select.test.mjs checks the actual DOM probe.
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
        applied: () => applied,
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
    name: 'Action',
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
      if (state.mainUnavailable) throw new Error('Main frame detached');
      state.frameRead?.(args);
      // Synthetic page-side registry and witness, exercising the real
      // resolver's pinned-element path without launching Chromium.
      return new Handle(
        args
          ? {
              results: [node],
              truncated: false,
              byNodeId: new Map([[node.nodeId, element]]),
            }
          : { changed: () => false, enterButton: () => null, stop() {} },
      );
    },
  };
  const page = Object.assign(new EventEmitter(), {
    context: () => context,
    url: () => state.url,
    title: () => state.title(),
    viewportSize: () => {
      if (state.captureError) throw new Error('Snapshot unavailable');
      return null;
    },
    frames: () => [frame],
    mainFrame: () => frame,
    isClosed: () => state.pageClosed === true,
    async evaluate(fn, probe) {
      return probe.evaluate(fn);
    },
    async evaluateHandle() {
      const probeNo = ++state.domProbes;
      if (probeNo > 1 && state.stallRearm === 'install')
        return new Promise(() => {});
      if (probeNo > 1 && state.stallRearm === 'rejected install')
        throw new Error('Replacement probe unavailable');
      const document = state.document;
      const handle = new Handle({
        state() {
          if (state.probeLost || document !== state.document)
            throw new Error('DOM observer detached');
          if (probeNo > 1 && state.stallRearm === 'read')
            return new Promise(() => {});
          state.onProbeRead?.(probeNo);
          return {
            sameDocument: true,
            structural: state.structural ?? 1,
            lastAt: 0,
            now: state.churn ? 0 : 500,
          };
        },
        stop() {
          state.stoppedProbes.push(probeNo);
          if (probeNo > 1 && state.stallRearm === 'stop') {
            state.cleanupStarted?.resolve();
            return new Promise(() => {});
          }
        },
      });
      handle.dispose = async () => {
        state.disposedProbes.push(probeNo);
        if (probeNo > 1 && state.stallRearm === 'dispose') {
          state.cleanupStarted?.resolve();
          return new Promise(() => {});
        }
      };
      if (probeNo > 1 && state.stallRearm === 'late install')
        await state.installWait.promise;
      return handle;
    },
    goto: async () => {
      await dispatch('navigate');
      return null;
    },
    keyboard: { press: async (key) => dispatch('keyboard.press', key) },
    mouse: { wheel: async () => dispatch('wheel') },
  });
  pages.push(page);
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
  // Exercise the real bounded settlers with short limits; a quiescent DOM
  // probe already reports enough quiet time to finish on the first poll.
  const waiter = session.waiter;
  const beginDom = waiter.beginDomSettle.bind(waiter);
  t.mock.method(waiter, 'beginDomSettle', async (page, options) => {
    const observation = await beginDom(page, {
      ...options,
      maxMs: state.domMaxMs ?? 0,
    });
    return {
      ...observation,
      async settle(signal) {
        if (state.waitError) throw new Error('Wait failed');
        return observation.settle(signal);
      },
    };
  });
  const beginWriteDom = waiter.beginWriteDomSettle.bind(waiter);
  t.mock.method(waiter, 'beginWriteDomSettle', async (page, options) => {
    const observation = await beginWriteDom(page, {
      ...options,
      maxMs: state.domMaxMs ?? 300,
    });
    return {
      ...observation,
      async settle(signal) {
        if (state.waitError) throw new Error('Wait failed');
        return observation.settle(signal);
      },
    };
  });
  const beginNetwork = waiter.beginNetworkSettle.bind(waiter);
  t.mock.method(waiter, 'beginNetworkSettle', (page) =>
    beginNetwork(page, { graceMs: 0, quietMs: 0, maxMs: 0 }),
  );
  const watchWriteNetwork = waiter.watchWriteNetwork.bind(waiter);
  t.mock.method(waiter, 'watchWriteNetwork', (page) =>
    watchWriteNetwork(page, {
      graceMs: state.networkGraceMs ?? 0,
      quietMs: state.networkQuietMs ?? 0,
      maxMs: state.networkMaxMs ?? 50,
    }),
  );
  const { snapshotId, pageId } = await session.getSnapshot();
  const target = { snapshotId, pageId, nodeId: node.nodeId };
  const click = { name: 'click', args: { target } };
  const execute = (call, options) =>
    session.executeTool(call, {
      onWritePhase: (phase) => events.push(phase),
      ...options,
    });
  return {
    session,
    context,
    pages,
    page,
    state,
    node,
    target,
    click,
    execute,
    events,
  };
}

// These explicit callbacks exercise the browser port's opt-in lifecycle.
// In the Worker, the actual grant classifier only admits click / plain
// Enter as possible business writes; the other primitives are regression
// coverage for the lower-level opt-in, not examples of production grants.
const writeTools = [
  ['click', 'button', (target) => ({ target }), 'click'],
  ['press', 'button', (target) => ({ target, key: 'Enter' }), 'element.press'],
  ['type_text', 'input', (target) => ({ target, text: 'QA input' }), 'fill'],
  [
    'select_option',
    'select',
    (target) => ({ target, value: 'Chosen' }),
    'selectOption',
  ],
];

for (const [name, tag, args, primitive] of [
  ...writeTools,
  ['navigate', 'button', () => ({ url: `${origin}/approved` }), 'navigate'],
  ['hover', 'button', (target) => ({ target }), 'hover'],
  [
    'scroll',
    'button',
    ({ pageId }) => ({ pageId, direction: 'down', pixels: 120 }),
    'wheel',
  ],
]) {
  test(`${name}: phase changes only at the ${primitive} driver boundary for writes`, async (t) => {
    const { execute, target, events } = await fixture(t, tag);
    const pending = execute({ name, args: args(target) });
    assert.deepEqual(
      events,
      ['pre_dispatch'],
      'entry notification is synchronous',
    );
    const result = await pending;
    const read = ['navigate', 'hover', 'scroll'].includes(name);
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(events, [
      'pre_dispatch',
      ...(read ? [] : ['dispatching']),
      `driver:${primitive}`,
    ]);
    assert.deepEqual(Object.keys(result).sort(), [
      'actionId',
      'data',
      'evidenceRefs',
      'reasonCode',
      'requestId',
      'status',
    ]);
  });
}

test('invalid, stale, denied, and already cancelled input never cross the write boundary', async (t) => {
  const { execute, click, target, state, events } = await fixture(t);
  const assertPreDispatch = async (call, reason, options) => {
    events.length = 0;
    assert.equal((await execute(call, options)).reasonCode, reason);
    assert.deepEqual(events, ['pre_dispatch']);
  };
  await assertPreDispatch({ name: 'click', args: {} }, 'VALIDATION_ERROR');
  await assertPreDispatch(
    { name: 'press', args: { key: 'Enter' } },
    'VALIDATION_ERROR',
  );
  await assertPreDispatch(
    {
      name: 'click',
      args: { target: { ...target, snapshotId: randomUUID() } },
    },
    'VERSION_CONFLICT',
  );
  state.href = 'https://off-scope.test/';
  await assertPreDispatch(click, 'TARGET_NOT_ALLOWED');
  await assertPreDispatch(click, 'USER_CANCELLED', {
    signal: AbortSignal.abort(),
  });
});

for (const [phase, effect, reasonCode] of [
  [
    'driver timeout',
    () => {
      throw new Error('Timeout after click');
    },
    'ACTION_TIMEOUT',
  ],
  [
    'wait error',
    (state) => {
      state.waitError = true;
    },
    'BROWSER_UNAVAILABLE',
  ],
  [
    'snapshot error',
    (state) => {
      state.captureError = true;
    },
    'BROWSER_UNAVAILABLE',
  ],
]) {
  test(`an attempted click followed by ${phase} retains the dispatch signal`, async (t) => {
    const { execute, click, state, events } = await fixture(t);
    state.effect = () => effect(state);
    const result = await execute(click);
    assert.equal(result.status, 'failed');
    assert.equal(result.reasonCode, reasonCode);
    assert.equal(result.data.snapshotId, click.args.target.snapshotId);
    assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
  });
}

for (const [label, effect, settled, unconfirmed] of [
  [
    'DOM cap',
    (state) => {
      state.churn = true;
    },
    false,
    false,
  ],
  [
    'DOM probe lost',
    (state) => {
      state.probeLost = true;
    },
    false,
    false,
  ],
  [
    'title fallback',
    (state) => {
      state.title = async () => {
        throw new Error('Title unavailable');
      };
    },
    false,
    false,
  ],
  [
    'main frame fallback',
    (state) => {
      state.mainUnavailable = true;
    },
    false,
    false,
  ],
  [
    'page closed during capture',
    (state) => {
      state.title = async () => {
        state.pageClosed = true;
        return 'Workflow';
      };
    },
    false,
    true,
  ],
  [
    'another HTTP request is still pending after the first fully completed',
    (_state, page) => {
      const first = httpRequest(page);
      first.headers(200);
      first.finish();
      httpRequest(page, { method: 'PATCH' });
    },
    false,
    true,
  ],
]) {
  test(`${label} affects observation stability independently from write completion`, async (t) => {
    const { execute, click, state, page, events } = await fixture(t);
    state.effect = () => effect(state, page);
    const result = await execute(click);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.data.settled, settled);
    assert.deepEqual(events, [
      'pre_dispatch',
      'dispatching',
      'driver:click',
      ...(unconfirmed ? ['unconfirmed'] : []),
    ]);
    if (!unconfirmed) assert.equal(result.data.settled, false);
  });
}

for (const [name, tag, args, primitive] of writeTools) {
  test(`${name} watches before dispatch and reports a pending write beyond the wait cap`, async (t) => {
    const { execute, target, state, page, context, events } = await fixture(
      t,
      tag,
    );
    state.effect = () => httpRequest(page, { method: 'PATCH' }).headers(200);
    assert.equal(
      (await execute({ name, args: args(target) })).status,
      'succeeded',
    );
    assert.deepEqual(events, [
      'pre_dispatch',
      'dispatching',
      `driver:${primitive}`,
      'unconfirmed',
    ]);
    assert.equal(
      context.listenerCount('requestfinished'),
      0,
      'context observer is released',
    );
  });
}

for (const writeClick of ['open', 'choose']) {
  test(`custom select retains a pending request from the ${writeClick} click`, async (t) => {
    const { execute, target, state, page, events } = await fixture(t, 'custom');
    state.effect = (primitive) => {
      if (primitive === writeClick) httpRequest(page);
    };
    const result = await execute({
      name: 'select_option',
      args: { target, value: 'Chosen' },
    });
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(events, [
      'pre_dispatch',
      'dispatching',
      'driver:open',
      'dispatching',
      'driver:choose',
      'unconfirmed',
    ]);
  });
}

for (const code of [400, 500, 503]) {
  test(`a fully received HTTP ${code} is observed and an unrelated pending GET is ignored`, async (t) => {
    const { execute, click, state, page, events } = await fixture(t);
    state.networkMaxMs = 500;
    let finished = false;
    state.effect = () => {
      const post = httpRequest(page);
      post.headers(code);
      httpRequest(page, { method: 'GET' });
      setImmediate(() => {
        post.finish();
        finished = true;
      });
      state.title = async () => {
        assert.equal(
          finished,
          true,
          'snapshot waits for completion, not headers',
        );
        return 'Workflow';
      };
    };
    assert.equal((await execute(click)).status, 'succeeded');
    assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
  });
}

test('completed POST is known while DOM churn and failed periodic GETs leave the observation unsettled', async (t) => {
  const { execute, click, state, page, events } = await fixture(t);
  state.domMaxMs = 60;
  state.networkMaxMs = 300;
  state.churn = true;
  state.effect = () => {
    const post = httpRequest(page);
    post.headers(200);
    post.finish();
    const polling = httpRequest(page, { method: 'GET', url: `${origin}/poll` });
    polling.headers(502);
    polling.finish();
  };
  const result = await execute(click);
  assert.equal(result.status, 'succeeded');
  assert.equal(
    result.data.settled,
    false,
    'the DOM probe only affects observation',
  );
  assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
});

test('a write request that fails after response headers remains outcome unknown', async (t) => {
  const { execute, click, state, page, events } = await fixture(t);
  state.effect = () => {
    const post = httpRequest(page);
    post.headers(200);
    post.fail();
  };
  const result = await execute(click);
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(events, [
    'pre_dispatch',
    'dispatching',
    'driver:click',
    'unconfirmed',
  ]);
});

for (const late of ['pending', 'failed after headers']) {
  test(`a request ${late} during snapshot still prevents write confirmation`, async (t) => {
    const { execute, click, state, page, events } = await fixture(t);
    state.effect = () => {
      const post = httpRequest(page);
      post.headers(204);
      post.finish();
      state.title = async () => {
        const lateRequest = httpRequest(page, { method: 'PUT' });
        if (late !== 'pending') {
          lateRequest.headers(200);
          lateRequest.fail();
        }
        return 'Workflow';
      };
    };
    assert.equal((await execute(click)).status, 'succeeded');
    assert.deepEqual(events, [
      'pre_dispatch',
      'dispatching',
      'driver:click',
      'unconfirmed',
    ]);
  });
}

test('a redirected fetch with headers but a lost body stays unconfirmed without any DOM loss', async (t) => {
  const { execute, click, state, page, events } = await fixture(t);
  state.effect = () => {
    const post = httpRequest(page);
    post.headers(303);
    post.finish();
    const read = httpRequest(page, {
      method: 'GET',
      redirectedFrom: post.request,
    });
    read.headers(200);
    read.fail();
  };
  const result = await execute(click);
  assert.equal(result.status, 'succeeded');
  assert.equal(
    result.data.settled,
    false,
    'failed redirect GET only degrades observation',
  );
  assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
});

for (const redirect of [
  'finished',
  '303 response lost',
  'destination body lost',
  'same-document',
  'foreign origin',
  'no rearm budget',
  'stalled rearm install',
  'stalled rearm read',
  'later unproven document',
]) {
  test(`POST 303: ${redirect}`, { timeout: 1500 }, async (t) => {
    const { execute, state, page, target, events } = await fixture(t);
    const observationConfirmed = redirect === 'finished';
    const outcomeUnknown =
      redirect === '303 response lost' || redirect === 'foreign origin';
    const stalls = redirect.startsWith('stalled rearm');
    state.domMaxMs = redirect === 'no rearm budget' ? 0 : 100;
    if (stalls) state.stallRearm = redirect.split(' ').at(-1);
    state.effect = () => {
      const post = httpRequest(page, { navigation: true });
      post.headers(303);
      if (redirect === '303 response lost') {
        post.fail();
        return;
      }
      post.finish();
      const url =
        redirect === 'foreign origin'
          ? 'https://unowned.test/done'
          : `${origin}/approved/done`;
      const destination = httpRequest(page, {
        method: 'GET',
        url,
        navigation: true,
        redirectedFrom: post.request,
      });
      destination.headers(200);
      state.url = url;
      page.emit('framenavigated', page.mainFrame());
      if (redirect === 'same-document') {
        // Simulate a dead probe with only a history event, not proof of a
        // new document, even if the request completed at that URL.
        state.probeLost = true;
      } else {
        state.document++;
        page.emit('domcontentloaded', page);
      }
      if (redirect === 'destination body lost') destination.fail();
      else destination.finish();
      if (redirect === 'later unproven document') {
        state.title = async () => {
          state.document++;
          // A later commit with the same URL is not the confirmed document.
          page.emit('framenavigated', page.mainFrame());
          return 'Replacement';
        };
      }
    };
    const result = await execute({
      name: 'press',
      args: { key: 'Enter', target },
    });
    if (redirect === 'foreign origin') {
      assert.equal(result.status, 'denied');
      assert.equal(result.reasonCode, 'TARGET_NOT_ALLOWED');
      assert.equal(typeof result.data.reason, 'string');
      assert.match(result.data.reason, /allowedOrigins|navigate/);
      assert.equal(result.data.snapshot.displayUrl, 'https://unowned.test');
      assert.equal(result.data.snapshot.title, '');
      assert.deepEqual(result.data.snapshot.nodes, []);
    } else {
      assert.equal(result.status, 'succeeded');
      assert.equal(result.data.displayUrl, state.url);
    }
    assert.equal(
      state.domProbes,
      observationConfirmed || stalls || redirect === 'later unproven document'
        ? 2
        : 1,
      'only a completed owned replacement within the cap re-arms, at most once',
    );
    assert.deepEqual(events, [
      'pre_dispatch',
      'dispatching',
      'driver:element.press',
      ...(outcomeUnknown ? ['unconfirmed'] : []),
    ]);
    if (
      !outcomeUnknown &&
      redirect !== 'foreign origin' &&
      !observationConfirmed
    )
      assert.equal(result.data.settled, false);
  });
}

test('untracked tools do not opt into the new completion wait', async (t) => {
  const { session, target, state, page, context } = await fixture(t, 'input');
  state.effect = () => {
    assert.equal(page.listenerCount('requestfinished'), 0);
    assert.equal(context.listenerCount('requestfinished'), 0);
    httpRequest(page);
  };
  assert.equal(
    (
      await session.executeTool({
        name: 'type_text',
        args: { target, text: 'QA input' },
      })
    ).status,
    'succeeded',
  );
});

test('session cancellation after dispatch preserves the click cancellation envelope', async (t) => {
  const { session, execute, click, state, events } = await fixture(t);
  state.effect = () => session.cancel();
  const result = await execute(click);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.reasonCode, 'USER_CANCELLED');
  assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
});

test('cancellation during the post-press snapshot makes its legacy success unconfirmed', async (t) => {
  const { execute, state, target, events } = await fixture(t);
  const controller = new AbortController();
  state.effect = () => {
    state.title = async () => {
      controller.abort();
      return 'Workflow';
    };
  };
  const result = await execute(
    { name: 'press', args: { target, key: 'Enter' } },
    { signal: controller.signal },
  );
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(events, [
    'pre_dispatch',
    'dispatching',
    'driver:element.press',
    'unconfirmed',
  ]);
});

test('closing during a dispatched click preserves its phase and leaves a queued call in pre-dispatch', async (t) => {
  const { session, context, execute, click, state, events } = await fixture(t);
  const started = Promise.withResolvers();
  state.effect = () =>
    new Promise((_, reject) => {
      context.once('close', () => reject(new Error('Context closed')));
      started.resolve();
    });
  const running = execute(click);
  await started.promise;
  const queuedPhases = [];
  const queuedFailure = assert.rejects(
    execute(click, {
      onWritePhase: (phase) => queuedPhases.push(phase),
    }),
    /is closed/,
  );
  assert.deepEqual(queuedPhases, ['pre_dispatch']);
  await session.close();
  assert.equal((await running).status, 'cancelled');
  await queuedFailure;
  assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
  assert.deepEqual(queuedPhases, ['pre_dispatch']);
});

function completeNavigation(state, page, url, redirectedFrom = null) {
  const destination = httpRequest(page, {
    method: 'GET',
    url,
    navigation: true,
    redirectedFrom,
  });
  destination.headers(200);
  state.document++;
  state.url = url;
  page.emit('framenavigated', page.mainFrame());
  page.emit('domcontentloaded');
  destination.finish();
}

function complete303(state, page, url) {
  const post = httpRequest(page, { navigation: true });
  post.headers(303);
  post.finish();
  completeNavigation(state, page, url, post.request);
}

test('a rejected replacement install consumes the single re-arm allowance even with budget remaining', async (t) => {
  const { session, execute, click, state, page, events } = await fixture(t);
  state.effect = () => complete303(state, page, `${origin}/approved/receipt`);
  state.stallRearm = 'rejected install';
  const result = await execute(click);
  assert.equal(result.status, 'succeeded');
  assert.equal(state.domProbes, 2);
  assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
  assert.equal(result.data.settled, false);
  assert.equal(
    (await session.executeTool({ name: 'observe', args: {} })).status,
    'succeeded',
  );
});

for (const scenario of [
  'context-only lost popup response',
  'new page without observed request',
  'initial navigation has no frame',
  'existing sibling',
]) {
  test(`write through new page: ${scenario}`, async (t) => {
    const { execute, click, context, pages, page, state, events } =
      await fixture(t);
    const sibling = Object.assign(new EventEmitter(), {
      context: () => context,
      mainFrame: () => ({ page: () => sibling }),
      isClosed: () => false,
      url: () => `${origin}/approved/receipt`,
    });
    if (scenario === 'existing sibling') pages.push(sibling);
    const initialListeners = context.listenerCount('page');
    state.effect = () => {
      if (scenario === 'initial navigation has no frame') {
        const request = httpRequest(page, {
          navigation: true,
          pageEvents: false,
          requestFrame: () => {
            throw new Error('initial frame not created yet');
          },
        });
        request.headers(200);
        request.fail();
        // No page event is delivered, e.g. the initial response is lost.
        return;
      }
      if (scenario !== 'new page without observed request') {
        const request = httpRequest(sibling, {
          navigation: true,
          pageEvents: false,
        });
        request.headers(200);
        request.fail();
      }
      if (scenario !== 'existing sibling') {
        pages.push(sibling);
        context.emit('page', sibling);
        page.emit('popup', sibling);
      }
    };
    const receipt = await execute(click);
    assert.equal(receipt.status, 'succeeded');
    assert.equal(receipt.data.displayUrl, `${origin}/approved`);
    assert.deepEqual(events, [
      'pre_dispatch',
      'dispatching',
      'driver:click',
      ...(scenario === 'existing sibling' ? [] : ['unconfirmed']),
    ]);
    assert.equal(context.listenerCount('page'), initialListeners);
    assert.equal(context.listenerCount('request'), 0);
    assert.equal(context.listenerCount('requestfinished'), 0);
    assert.equal(context.listenerCount('requestfailed'), 0);
    assert.equal(page.listenerCount('popup'), 0);
  });
}

for (const url of [`${origin}/approved/receipt`, `${origin}/approved`]) {
  test(`document replaced while title is captured: recapture ${url}`, async (t) => {
    const { execute, click, state, page, node, events } = await fixture(t);
    let reads = 0;
    state.effect = () => {
      state.title = async () => {
        if (++reads === 1) {
          complete303(state, page, url);
          node.text = 'Receipt';
          return 'Old title';
        }
        return 'Receipt title';
      };
    };
    const receipt = await execute(click);
    assert.equal(receipt.status, 'succeeded');
    assert.equal(receipt.data.displayUrl, url);
    assert.equal(receipt.data.title, 'Receipt title');
    assert.equal(receipt.data.nodes[0].text, 'Receipt');
    assert.equal(reads, 2);
    assert.equal(state.domProbes, 2);
    assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
  });
}

test('document replaced during node extraction is re-observed, not confirmed as a mixed snapshot', async (t) => {
  const { execute, click, state, page, node, events } = await fixture(t);
  const destination = `${origin}/approved/receipt`;
  state.effect = () => {
    state.title = async () => (state.document ? 'Receipt' : 'Old title');
    state.frameRead = (args) => {
      if (!args) return;
      state.frameRead = undefined;
      completeNavigation(state, page, destination);
      node.text = 'Receipt';
    };
  };
  const result = await execute(click);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.data.displayUrl, destination);
  assert.equal(result.data.title, 'Receipt');
  assert.equal(result.data.nodes[0].text, 'Receipt');
  assert.equal(state.domProbes, 2);
  assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
});

test('document lost at the same URL without replacement proof affects observation only', async (t) => {
  const { execute, click, state, events } = await fixture(t);
  state.effect = () => {
    state.title = async () => {
      state.document++;
      return 'Unproved document';
    };
  };
  const result = await execute(click);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.data.settled, false);
  assert.equal(state.domProbes, 1);
  assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
});

for (const result of [
  'GET still in flight',
  'GET finished but not committed',
]) {
  test(`a late main document ${result} cannot be vouched for by the old DOM`, async (t) => {
    const { execute, click, state, page, events } = await fixture(t);
    state.domMaxMs = 100;
    state.effect = () => {
      state.title = async () => {
        const get = httpRequest(page, {
          method: 'GET',
          navigation: true,
          url: `${origin}/approved/receipt`,
        });
        get.headers(200);
        if (result === 'GET finished but not committed') get.finish();
        return 'Still editing';
      };
    };
    const receipt = await execute(click);
    assert.equal(receipt.status, 'succeeded');
    assert.equal(receipt.data.settled, false);
    assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
  });
}

test('two unfinished independent main navigation requests do not change known write outcome', async (t) => {
  const { execute, click, state, page, events } = await fixture(t);
  state.effect = () => {
    const url = `${origin}/approved/receipt`;
    const first = httpRequest(page, { method: 'POST', url, navigation: true });
    const second = httpRequest(page, { method: 'GET', url, navigation: true });
    first.headers(200);
    second.headers(204);
    state.url = url;
    state.document++;
    page.emit('framenavigated', page.mainFrame());
    page.emit('domcontentloaded');
    first.finish();
    second.finish();
  };
  const result = await execute(click);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.data.settled, false);
  assert.equal(state.domProbes, 1, 'no unique navigation proof to re-arm');
  assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
});

// Advance the network/DOM/cleanup timers deterministically. No assertions on
// OS scheduling or real browser response times.
function virtualClock(t) {
  const epoch = 100_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: epoch });
  const now = () => Date.now() - epoch;
  t.mock.method(performance, 'now', now);
  return {
    now,
    async run(operation) {
      let done = false;
      void operation.then(
        () => {
          done = true;
        },
        () => {
          done = true;
        },
      );
      for (let i = 0; i < 200; i++) {
        await new Promise(setImmediate);
        if (done) return operation;
        t.mock.timers.tick(25);
      }
      assert.fail('classified observation exceeded 5000 virtual ms');
    },
  };
}

test('normal same-origin 303 has room for a real zero-change replacement quiet window', async (t) => {
  const clock = virtualClock(t);
  const { execute, click, state, page, events } = await fixture(t);
  state.structural = 0;
  state.networkGraceMs = 250;
  state.networkQuietMs = 250;
  state.networkMaxMs = 2500;
  state.domMaxMs = 1500;
  state.effect = () => complete303(state, page, `${origin}/approved/receipt`);
  const result = await clock.run(execute(click));
  assert.equal(result.status, 'succeeded');
  assert.equal(result.data.displayUrl, `${origin}/approved/receipt`);
  assert.equal(state.domProbes, 2);
  assert.equal(
    clock.now(),
    550,
    '250 ms network grace + 300 ms fresh DOM quiet',
  );
  assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
});

test('a replacement install arriving after its deadline is released without delaying later observations', async (t) => {
  const clock = virtualClock(t);
  const { session, execute, click, state, page, events } = await fixture(t);
  state.domMaxMs = 100;
  state.stallRearm = 'late install';
  state.installWait = Promise.withResolvers();
  state.effect = () => complete303(state, page, `${origin}/approved/receipt`);
  const receipt = await clock.run(execute(click));
  assert.equal(receipt.status, 'succeeded');
  assert.equal(receipt.data.settled, false);
  assert.equal(clock.now(), 100);
  assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
  assert.equal(
    (await session.executeTool({ name: 'observe', args: {} })).status,
    'succeeded',
  );
  assert.equal(state.domProbes, 2);
  state.installWait.resolve();
  await new Promise(setImmediate);
  assert.ok(state.stoppedProbes.includes(2));
  assert.ok(state.disposedProbes.includes(2));
});

for (const late of [
  'during DOM settle',
  'during snapshot',
  'too near DOM deadline',
]) {
  test(`late finished request ${late} requires a new quiet interval and observation`, async (t) => {
    const clock = virtualClock(t);
    const { execute, click, state, page, events } = await fixture(t);
    state.networkGraceMs = 250;
    state.networkQuietMs = 250;
    state.networkMaxMs = 2500;
    state.domMaxMs = late === 'too near DOM deadline' ? 200 : 1500;
    let finishedAt = null;
    const captures = [];
    const startLate = () => {
      const post = httpRequest(page);
      post.headers(204);
      setTimeout(
        () => {
          post.finish();
          finishedAt = clock.now();
        },
        late === 'too near DOM deadline' ? 175 : 50,
      );
    };
    state.effect = () => {
      const post = httpRequest(page);
      post.headers(200);
      post.finish();
      if (late === 'during DOM settle') {
        state.onProbeRead = () => {
          state.onProbeRead = undefined;
          startLate();
        };
      }
      state.title = async () => {
        captures.push(clock.now());
        if (captures.length === 1 && late !== 'during DOM settle') startLate();
        // Even though the late request is fully received before the first
        // snapshot finishes, that snapshot has no post-response quiet proof.
        if (captures.length === 1) {
          await new Promise((resolve) =>
            setTimeout(resolve, late === 'too near DOM deadline' ? 175 : 75),
          );
          return 'Editing';
        }
        return 'Saved';
      };
    };
    const receipt = await clock.run(execute(click));
    const confirmed = late !== 'too near DOM deadline';
    assert.equal(receipt.status, 'succeeded');
    assert.equal(receipt.data.title, confirmed ? 'Saved' : 'Editing');
    assert.equal(captures.length, confirmed ? 2 : 1);
    assert.notEqual(finishedAt, null);
    if (confirmed)
      assert.ok(
        captures[1] >= finishedAt + 250,
        'capture follows a full second quiet interval',
      );
    assert.deepEqual(events, [
      'pre_dispatch',
      'dispatching',
      'driver:click',
      ...(confirmed ? [] : ['unconfirmed']),
    ]);
  });
}

test('completion at the first network cap without a quiet interval stays unconfirmed', async (t) => {
  const clock = virtualClock(t);
  const { execute, click, state, page, events } = await fixture(t);
  state.networkGraceMs = 250;
  state.networkQuietMs = 250;
  state.networkMaxMs = 2500;
  let finished = false;
  state.effect = () => {
    const post = httpRequest(page);
    post.headers(200);
    setTimeout(() => {
      post.finish();
      finished = true;
    }, 2475);
    state.title = async () => {
      assert.equal(finished, true);
      return 'Saved';
    };
  };
  assert.equal((await clock.run(execute(click))).status, 'succeeded');
  assert.deepEqual(events, [
    'pre_dispatch',
    'dispatching',
    'driver:click',
    'unconfirmed',
  ]);
});

for (const stall of ['stop', 'dispose']) {
  for (const cancel of [false, true]) {
    test(`replacement probe ${stall}: ${cancel ? 'cancel' : 'deadline'} releases the session lock`, async (t) => {
      const clock = virtualClock(t);
      const { session, execute, click, state, page, events } = await fixture(t);
      state.domMaxMs = 100;
      state.stallRearm = stall;
      state.cleanupStarted = Promise.withResolvers();
      const controller = new AbortController();
      state.effect = () =>
        complete303(state, page, `${origin}/approved/receipt`);
      const running = execute(click, { signal: controller.signal });
      const following = session.executeTool({ name: 'observe', args: {} });
      if (cancel)
        void state.cleanupStarted.promise.then(() => controller.abort());
      const receipt = await clock.run(running);
      assert.equal(receipt.status, cancel ? 'cancelled' : 'succeeded');
      assert.equal(
        clock.now(),
        cancel ? 0 : 100,
        'no wait beyond the original deadline or cancellation',
      );
      assert.ok(state.stoppedProbes.includes(2));
      assert.ok(
        state.disposedProbes.includes(2),
        'release is attempted even if stop never returned',
      );
      assert.equal(
        (await following).status,
        'succeeded',
        'queued call is not held by abandoned cleanup',
      );
      assert.equal(
        events.filter((event) => event === 'driver:click').length,
        1,
      );
    });
  }
}

test('a stalled recapture cannot publish a late snapshot or consume the next action evidence', async (t) => {
  const clock = virtualClock(t);
  const { session, execute, click, state, page, events } = await fixture(t);
  const stalledTitle = Promise.withResolvers();
  state.domMaxMs = 100;
  let read = 0;
  state.effect = () => {
    state.title = async () => {
      if (++read === 1) {
        completeNavigation(state, page, `${origin}/approved/receipt`);
        return 'Old document';
      }
      if (read === 2) return stalledTitle.promise;
      return 'Later inspection';
    };
  };
  const receipt = await clock.run(execute(click));
  assert.equal(read, 2, 'recapture was attempted');
  assert.equal(receipt.status, 'succeeded');
  assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
  const observed = await session.executeTool({ name: 'observe', args: {} });
  assert.equal(observed.data.title, 'Later inspection');
  let frameReads = 0;
  state.frameRead = () => frameReads++;
  stalledTitle.resolve('Abandoned');
  await new Promise(setImmediate);
  assert.equal(frameReads, 0, 'late title must not start any more reads');
  assert.equal(
    (await session.getSnapshot()).snapshotId,
    observed.data.snapshotId,
  );
});

async function receiptDiagnostics(context, page) {
  context.emit('dialog', {
    page: () => page,
    type: () => 'alert',
    message: () => 'Receipt ready',
    async accept() {},
  });
  page.emit('download', {
    suggestedFilename: () => 'receipt.txt',
    url: () => `${origin}/approved/receipt.txt`,
    failure: async () => null,
    delete: async () => {},
  });
  await Promise.resolve();
  await Promise.resolve();
}

async function fullWitnessRegistry(session, target) {
  const ids = [];
  // The fixture already has one snapshot. Fill the retained registry to
  // twelve; the initial post-click capture will evict that first snapshot.
  for (let i = 0; i < 11; i++) {
    const snapshot = await session.getSnapshot({ forceFresh: true });
    ids.push(snapshot.snapshotId);
  }
  return {
    oldestAfterFirstCapture: ids[0],
    call: {
      name: 'click',
      args: { target: { ...target, snapshotId: ids.at(-1) } },
    },
  };
}

test('a recapture crossing its deadline in summaries does not drain diagnostics or evict retained witnesses', async (t) => {
  const clock = virtualClock(t);
  const { session, execute, target, context, state, page, events } =
    await fixture(t);
  const { oldestAfterFirstCapture, call } = await fullWitnessRegistry(
    session,
    target,
  );
  const retained = () =>
    snapshotFrameUnchanged(
      page,
      oldestAfterFirstCapture,
      'main',
      page.mainFrame(),
    );
  assert.equal(await retained(), true);
  state.domMaxMs = 100;
  let reads = 0;
  state.effect = () => {
    state.title = async () => {
      if (++reads === 1) {
        complete303(state, page, `${origin}/approved/receipt`);
        return 'Old';
      }
      if (reads === 2) {
        await receiptDiagnostics(context, page);
        t.mock.timers.tick(99 - clock.now());
        return 'Unaccepted';
      }
      return 'Inspection';
    };
  };
  const summaries = session.recorder.getSnapshotSummaries.bind(
    session.recorder,
  );
  let crossed = false;
  t.mock.method(session.recorder, 'getSnapshotSummaries', () => {
    if (reads === 2 && !crossed) {
      crossed = true;
      t.mock.timers.tick(2);
    }
    return summaries();
  });
  const result = await clock.run(execute(call));
  assert.equal(reads, 2);
  assert.equal(crossed, true);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.data.title, 'Old');
  assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
  assert.equal(
    await retained(),
    true,
    'discarding must not evict an earlier observed witness',
  );
  const inspected = await session.executeTool({ name: 'observe', args: {} });
  assert.equal(inspected.data.title, 'Inspection');
  assert.equal(inspected.data.dialogs[0].message, 'Receipt ready');
  assert.equal(inspected.data.downloads[0].suggestedFilename, 'receipt.txt');
  assert.equal(inspected.data.downloads[0].status, 'completed');
});

test('only an accepted recapture may evict witnesses and drain diagnostics, even if eviction crosses the deadline', async (t) => {
  const clock = virtualClock(t);
  const { session, execute, target, context, page, state, events } =
    await fixture(t);
  const frame = page.mainFrame();
  const original = frame.evaluateHandle.bind(frame);
  let instrumented = false;
  let evictions = 0;
  t.mock.method(frame, 'evaluateHandle', async (fn, args) => {
    const handle = await original(fn, args);
    if (!instrumented && !args) {
      instrumented = true;
      handle.value.stop = () => {
        evictions++;
        t.mock.timers.tick(2);
      };
    }
    return handle;
  });
  const { oldestAfterFirstCapture, call } = await fullWitnessRegistry(
    session,
    target,
  );
  assert.equal(
    await snapshotFrameUnchanged(page, oldestAfterFirstCapture, 'main', frame),
    true,
  );
  state.domMaxMs = 100;
  let reads = 0;
  state.effect = () => {
    state.title = async () => {
      if (++reads === 1) {
        complete303(state, page, `${origin}/approved/receipt`);
        return 'Old';
      }
      if (reads === 2) {
        await receiptDiagnostics(context, page);
        t.mock.timers.tick(99 - clock.now());
        return 'Accepted';
      }
      return 'Later';
    };
  };
  const result = await clock.run(execute(call));
  assert.equal(result.status, 'succeeded');
  assert.equal(
    result.data.title,
    'Accepted',
    'the committed observation is the one returned',
  );
  assert.equal(evictions, 1);
  assert.equal(
    await snapshotFrameUnchanged(page, oldestAfterFirstCapture, 'main', frame),
    false,
  );
  assert.equal(
    await snapshotFrameUnchanged(page, result.data.snapshotId, 'main', frame),
    true,
  );
  assert.equal(result.data.dialogs[0].message, 'Receipt ready');
  assert.equal(result.data.downloads[0].suggestedFilename, 'receipt.txt');
  assert.deepEqual(
    events,
    ['pre_dispatch', 'dispatching', 'driver:click'],
    'observation deadline does not undo the completed write',
  );
  const inspected = await session.executeTool({ name: 'observe', args: {} });
  assert.equal(inspected.data.dialogs, undefined);
  assert.equal(inspected.data.downloads, undefined);
});

test('a second document replacement while recapturing cannot reuse the settled probe', async (t) => {
  const { execute, click, state, page, events } = await fixture(t);
  state.effect = () => {
    state.title = async () => {
      completeNavigation(
        state,
        page,
        `${origin}/approved/receipt-${state.document + 1}`,
      );
      return 'Changing documents';
    };
  };
  const receipt = await execute(click);
  assert.equal(receipt.status, 'succeeded');
  assert.equal(receipt.data.settled, false);
  assert.equal(state.document, 2);
  assert.equal(state.domProbes, 2, 'at most one replacement probe');
  assert.deepEqual(events, ['pre_dispatch', 'dispatching', 'driver:click']);
});

for (const name of ['click', 'press']) {
  test(`classified ${name} with failed native confirmation replies is unconfirmed`, async (t) => {
    const { execute, target, state, context, page, events } = await fixture(t);
    let accepted = 0;
    state.effect = async () => {
      context.emit('dialog', {
        page: () => page,
        type: () => 'confirm',
        message: () => 'Confirm save?',
        async accept() {
          accepted++;
          throw new Error('Reply lost');
        },
        async dismiss() {
          assert.fail('the authorized reply was accept');
        },
      });
      await new Promise(setImmediate);
    };
    const receipt = await execute({
      name,
      args: {
        target,
        onDialog: 'accept',
        ...(name === 'press' ? { key: 'Enter' } : {}),
      },
    });
    assert.equal(accepted, 1);
    assert.equal(receipt.status, 'succeeded');
    assert.equal(receipt.data.dialogs[0].reason, '答复失败（页面可能已关闭）');
    assert.deepEqual(events, [
      'pre_dispatch',
      'dispatching',
      `driver:${name === 'press' ? 'element.press' : name}`,
      'unconfirmed',
    ]);
  });
}
