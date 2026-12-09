import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  BrowserSessionImpl,
  SCREENSHOT_CAPTURE_TIMEOUT_MS,
  SCREENSHOT_FRAME_TIMEOUT_MS,
  SCREENSHOT_MASK_MAX_MUTATION_NODES,
  SCREENSHOT_MASK_MAX_NODES,
  SCREENSHOT_MASK_TTL_MS,
  SessionRecorder,
  STABLE_REASON_CODES,
  maskScreenshotFrame,
  restoreScreenshotFrame,
} from '../dist/index.js';

function createMockElement(tag, options = {}) {
  const attrs = new Map(Object.entries(options.attrs ?? {}));
  const style = { visibility: options.visibility ?? '' };
  if (options.opacity !== undefined) style.opacity = options.opacity;
  const element = {
    nodeType: 1,
    localName: tag.toLowerCase(),
    tagName: tag.toUpperCase(),
    style,
    firstChild: null,
    lastChild: null,
    nextSibling: null,
    parentElement: null,
    parentNode: null,
    shadowRoot: null,
    hasAttributes() {
      return attrs.size > 0;
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    closest(selector) {
      const tags = new Set(selector.split(',').map((s) => s.trim()));
      let cursor = element;
      while (cursor) {
        if (cursor.nodeType === 1 && tags.has(cursor.localName)) return cursor;
        cursor = cursor.parentElement;
      }
      return null;
    },
    appendChild(child) {
      child.parentNode = this;
      child.parentElement = this;
      child.nextSibling = null;
      if (!this.firstChild) {
        this.firstChild = child;
        this.lastChild = child;
      } else {
        this.lastChild.nextSibling = child;
        this.lastChild = child;
      }
      return child;
    },
  };
  if (options.value !== undefined) {
    element.value = options.value;
  }
  return element;
}

function createMockText(initialData, onWrite) {
  let data = initialData;
  return {
    nodeType: 3,
    parentElement: null,
    parentNode: null,
    nextSibling: null,
    get data() {
      return data;
    },
    set data(next) {
      onWrite?.(next);
      data = next;
    },
  };
}

function createMockShadowRoot(host) {
  const shadowRoot = {
    nodeType: 11,
    host,
    firstChild: null,
    lastChild: null,
    appendChild(child) {
      child.parentNode = shadowRoot;
      child.parentElement = null;
      child.nextSibling = null;
      if (!shadowRoot.firstChild) {
        shadowRoot.firstChild = child;
        shadowRoot.lastChild = child;
      } else {
        shadowRoot.lastChild.nextSibling = child;
        shadowRoot.lastChild = child;
      }
      return child;
    },
  };
  host.shadowRoot = shadowRoot;
  return shadowRoot;
}

function createMockDomEnv({ customElementsSet = new Set() } = {}) {
  const html = createMockElement('html');
  const body = createMockElement('body');
  html.appendChild(body);

  const observers = [];
  const listeners = new Map();
  const timers = new Map();
  let nextTimerId = 1;
  let rafCalls = 0;
  let querySelectorAllCalls = 0;

  class MockMutationObserver {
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

  class MockHTMLInputElement {
    constructor(initial = '') {
      this._value = initial;
    }
    get value() {
      return this._value;
    }
    set value(next) {
      this._value = next === null || next === undefined ? '' : String(next);
    }
  }

  class MockHTMLTextAreaElement {
    constructor(initial = '') {
      this._value = initial;
    }
    get value() {
      return this._value;
    }
    set value(next) {
      this._value = next === null || next === undefined ? '' : String(next);
    }
  }

  const mockWindow = {
    MutationObserver: MockMutationObserver,
    HTMLInputElement: MockHTMLInputElement,
    HTMLTextAreaElement: MockHTMLTextAreaElement,
    customElements: {
      get(name) {
        return customElementsSet.has(name) ? class {} : undefined;
      },
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (listeners.get(type) === fn) listeners.delete(type);
    },
    requestAnimationFrame() {
      rafCalls += 1;
      return rafCalls;
    },
    cancelAnimationFrame() {},
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };

  const mockDocument = {
    nodeType: 9,
    documentElement: html,
    body,
    firstChild: html,
    querySelectorAll() {
      querySelectorAllCalls += 1;
      return [];
    },
  };

  function runInEnv(fn) {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    globalThis.window = mockWindow;
    globalThis.document = mockDocument;
    try {
      return fn();
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
    }
  }

  return {
    html,
    body,
    mockWindow,
    mockDocument,
    observers,
    listeners,
    timers,
    MockHTMLInputElement,
    MockHTMLTextAreaElement,
    getStats: () => ({ rafCalls, querySelectorAllCalls }),
    deliverMutations(records) {
      return runInEnv(() => {
        for (const observer of observers) {
          if (!observer.disconnected) observer.callback(records);
        }
      });
    },
    dispatchFieldEvent(type, target) {
      return runInEnv(() => {
        const listener = listeners.get(type);
        listener?.({ target, composedPath: () => [target] });
      });
    },
    runInEnv,
  };
}

test('screenshot timeout and budget constants enforce bounded capture and TTL ordering', () => {
  assert.equal(SCREENSHOT_FRAME_TIMEOUT_MS, 2000);
  assert.equal(SCREENSHOT_CAPTURE_TIMEOUT_MS, 10_000);
  assert.equal(SCREENSHOT_MASK_TTL_MS, 15_000);
  assert.ok(
    SCREENSHOT_MASK_TTL_MS >
      SCREENSHOT_FRAME_TIMEOUT_MS + SCREENSHOT_CAPTURE_TIMEOUT_MS,
  );
  assert.ok(SCREENSHOT_MASK_MAX_NODES >= 10_000);
  assert.ok(SCREENSHOT_MASK_MAX_MUTATION_NODES >= 5_000);
});

test('maskScreenshotFrame uses zero rAF / querySelectorAll, touches only matched nodes, and restores cleanly', () => {
  const secret = 'tok/alpha+secret 9f21';
  const encodedSecret = encodeURIComponent(secret);
  const env = createMockDomEnv({
    customElementsSet: new Set(['closed-secret-card']),
  });

  // 200 clean nodes that must never be written during mask or restore.
  let cleanWrites = 0;
  for (let i = 0; i < 200; i += 1) {
    const span = createMockElement('span');
    span.appendChild(
      createMockText(`clean row ${i}`, () => {
        cleanWrites += 1;
      }),
    );
    env.body.appendChild(span);
  }

  const secretText = createMockText(`Bearer ${secret} (${encodedSecret})`);
  const secretP = createMockElement('p', {
    attrs: { title: `tip:${secret}`, 'data-safe': 'unchanged' },
  });
  secretP.appendChild(secretText);
  env.body.appendChild(secretP);

  const input = Object.assign(
    new env.MockHTMLInputElement(`val=${secret}`),
    createMockElement('input', { attrs: { placeholder: `enter ${secret}` } }),
  );
  // Restore prototype-backed value property on the merged mock input.
  delete input.value;
  Object.setPrototypeOf(input, env.MockHTMLInputElement.prototype);
  input._value = `val=${secret}`;
  env.body.appendChild(input);

  const textarea = Object.assign(
    new env.MockHTMLTextAreaElement(`area=${secret}`),
    createMockElement('textarea'),
  );
  delete textarea.value;
  Object.setPrototypeOf(textarea, env.MockHTMLTextAreaElement.prototype);
  textarea._value = `area=${secret}`;
  env.body.appendChild(textarea);

  const img = createMockElement('img', { attrs: { alt: `avatar ${secret}` } });
  env.body.appendChild(img);

  const scriptEl = createMockElement('script');
  const scriptText = createMockText(`const token = "${secret}";`);
  scriptEl.appendChild(scriptText);
  env.body.appendChild(scriptEl);

  const styleEl = createMockElement('style');
  const styleText = createMockText(`/* ${secret} */`);
  styleEl.appendChild(styleText);
  env.body.appendChild(styleEl);

  const canvas = createMockElement('canvas', { visibility: 'visible' });
  const video = createMockElement('video');
  env.body.appendChild(canvas);
  env.body.appendChild(video);

  const openHost = createMockElement('open-secret-card');
  const shadowRoot = createMockShadowRoot(openHost);
  const shadowText = createMockText(`shadow ${secret}`);
  shadowRoot.appendChild(shadowText);
  env.body.appendChild(openHost);

  const closedHost = createMockElement('closed-secret-card');
  env.body.appendChild(closedHost);

  const key = '__mask_unit_test_1';
  env.runInEnv(() =>
    maskScreenshotFrame({
      values: [secret],
      key,
      ttlMs: 15_000,
    }),
  );

  // Zero rAF polling, zero querySelectorAll('*'), zero writes on clean nodes.
  assert.deepEqual(env.getStats(), { rafCalls: 0, querySelectorAllCalls: 0 });
  assert.equal(cleanWrites, 0);

  // MutationObserver uses narrow attributeFilter (no style/class storm).
  assert.equal(env.observers.length, 2);
  for (const obs of env.observers) {
    assert.equal(obs.observed.length, 1);
    assert.deepEqual(obs.observed[0].options.attributeFilter, [
      'placeholder',
      'title',
      'alt',
      'value',
    ]);
  }

  // All sensitive surfaces are masked.
  const bullets = '•'.repeat(secret.length);
  const encodedBullets = '•'.repeat(encodedSecret.length);
  assert.equal(secretText.data, `Bearer ${bullets} (${encodedBullets})`);
  assert.equal(secretP.getAttribute('title'), `tip:${bullets}`);
  assert.equal(input.value, `val=${bullets}`);
  assert.equal(input.getAttribute('placeholder'), `enter ${bullets}`);
  assert.equal(textarea.value, `area=${bullets}`);
  assert.equal(img.getAttribute('alt'), `avatar ${bullets}`);
  assert.equal(shadowText.data, `shadow ${bullets}`);
  assert.equal(canvas.style.visibility, 'hidden');
  assert.equal(video.style.visibility, 'hidden');
  assert.equal(closedHost.style.visibility, 'hidden');

  // Ignored containers (<script>, <style>) remain untouched.
  assert.equal(scriptText.data, `const token = "${secret}";`);
  assert.equal(styleText.data, `/* ${secret} */`);

  // Programmatic .value assignment while masked is synchronously redacted
  // without polling, and latest original is preserved for restore.
  env.runInEnv(() => {
    input.value = `updated=${secret}`;
    textarea.value = `updated-area=${secret}`;
  });
  assert.equal(input.value, `updated=${bullets}`);
  assert.equal(textarea.value, `updated-area=${bullets}`);

  // Incremental MutationObserver masks newly added nodes & updated text/attrs.
  const liveDiv = createMockElement('div', { attrs: { title: secret } });
  const liveText = createMockText(`live ${secret}`);
  liveDiv.appendChild(liveText);
  env.body.appendChild(liveDiv);
  env.deliverMutations([
    { type: 'childList', target: env.body, addedNodes: [liveDiv] },
  ]);
  assert.equal(liveText.data, `live ${bullets}`);
  assert.equal(liveDiv.getAttribute('title'), bullets);

  // Overwriting a previously masked node with clean text does not restore stale secret.
  secretText.data = 'now-clean';
  env.deliverMutations([{ type: 'characterData', target: secretText }]);
  assert.equal(secretText.data, 'now-clean');

  // Restore cleanly restores all DOM state, prototype descriptors, listeners, timers, observers.
  env.runInEnv(() => restoreScreenshotFrame(key));

  assert.equal(cleanWrites, 0);
  assert.equal(secretText.data, 'now-clean');
  assert.equal(secretP.getAttribute('title'), `tip:${secret}`);
  assert.equal(input.value, `updated=${secret}`);
  assert.equal(input.getAttribute('placeholder'), `enter ${secret}`);
  assert.equal(textarea.value, `updated-area=${secret}`);
  assert.equal(img.getAttribute('alt'), `avatar ${secret}`);
  assert.equal(shadowText.data, `shadow ${secret}`);
  assert.equal(liveText.data, `live ${secret}`);
  assert.equal(liveDiv.getAttribute('title'), secret);
  assert.equal(canvas.style.visibility, 'visible');
  assert.equal(video.style.visibility, '');
  assert.equal(closedHost.style.visibility, '');
  assert.equal(
    env.observers.every((obs) => obs.disconnected),
    true,
  );
  assert.equal(env.listeners.size, 0);
  assert.equal(env.timers.size, 0);
  assert.equal(env.mockWindow[key], undefined);

  // After restore, programmatic input.value writes are no longer intercepted.
  env.runInEnv(() => {
    input.value = `post-restore=${secret}`;
  });
  assert.equal(input.value, `post-restore=${secret}`);
});

test('maskScreenshotFrame enforces initial and sibling node budgets fail-closed and restores visibility/opacity', () => {
  const secret = 'budget-secret-token-77c1';
  const env = createMockDomEnv();

  const header = createMockElement('header');
  const headerText = createMockText(`top ${secret}`);
  header.appendChild(headerText);
  env.body.appendChild(header);

  const hugeList = createMockElement('section');
  const listTexts = [];
  for (let i = 0; i < 60; i += 1) {
    const row = createMockElement('div');
    const txt = createMockText(`row-${i} ${secret}`);
    row.appendChild(txt);
    hugeList.appendChild(row);
    listTexts.push(txt);
  }
  env.body.appendChild(hugeList);

  const footer = createMockElement('footer', { visibility: 'visible' });
  const footerText = createMockText(`footer ${secret}`);
  footer.appendChild(footerText);
  env.body.appendChild(footer);

  const key = '__mask_budget_test';
  env.runInEnv(() =>
    maskScreenshotFrame({
      values: [secret],
      key,
      ttlMs: 15_000,
      maxNodes: 10,
    }),
  );

  // Header scanned within budget -> text masked while staying visible.
  assert.equal(headerText.data, `top ${'•'.repeat(secret.length)}`);
  assert.equal(header.style.visibility, '');

  // Huge sibling list exceeded budget -> parent container hidden fail-closed
  // without scanning all 60 siblings.
  assert.equal(hugeList.style.visibility, 'hidden');
  assert.equal(hugeList.style.opacity, '0');
  assert.equal(
    listTexts[59].data,
    `row-59 ${secret}`,
    'tail sibling was not walked once budget capped',
  );

  // Unvisited trailing sibling container is also hidden fail-closed.
  assert.equal(footer.style.visibility, 'hidden');
  assert.equal(footer.style.opacity, '0');

  env.runInEnv(() => restoreScreenshotFrame(key));

  assert.equal(headerText.data, `top ${secret}`);
  assert.equal(hugeList.style.visibility, '');
  assert.equal(hugeList.style.opacity, undefined);
  assert.equal(footer.style.visibility, 'visible');
  assert.equal(footer.style.opacity, undefined);
});

test('maskScreenshotFrame enforces mutation node budget fail-closed and restores hidden containers', () => {
  const secret = 'mutation-cap-secret-41a8';
  const env = createMockDomEnv();

  const key = '__mask_mutation_cap_test';
  env.runInEnv(() =>
    maskScreenshotFrame({
      values: [secret],
      key,
      ttlMs: 15_000,
      maxNodes: 100,
      maxMutationNodes: 4,
    }),
  );

  const added = [];
  for (let i = 0; i < 6; i += 1) {
    const box = createMockElement('div');
    const txt = createMockText(`burst-${i} ${secret}`);
    box.appendChild(txt);
    env.body.appendChild(box);
    added.push({ box, txt });
  }

  env.deliverMutations([
    {
      type: 'childList',
      target: env.body,
      addedNodes: added.map((entry) => entry.box),
    },
  ]);

  // First two boxes fit within 4-node mutation budget (2 elements + 2 text nodes).
  assert.equal(added[0].txt.data, `burst-0 ${'•'.repeat(secret.length)}`);
  assert.equal(added[1].txt.data, `burst-1 ${'•'.repeat(secret.length)}`);
  assert.equal(added[0].box.style.visibility, '');

  // Remaining boxes exceed mutation budget -> hidden fail-closed.
  for (let i = 2; i < added.length; i += 1) {
    assert.equal(added[i].box.style.visibility, 'hidden');
    assert.equal(added[i].box.style.opacity, '0');
  }

  env.runInEnv(() => restoreScreenshotFrame(key));

  assert.equal(added[0].txt.data, `burst-0 ${secret}`);
  assert.equal(added[1].txt.data, `burst-1 ${secret}`);
  for (let i = 2; i < added.length; i += 1) {
    assert.equal(added[i].box.style.visibility, '');
    assert.equal(added[i].box.style.opacity, undefined);
  }
});

test('SessionRecorder.captureScreenshot falls back from fullPage timeout to viewport screenshot on live browser', async () => {
  const recorder = new SessionRecorder({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
  });
  const calls = [];
  const browser = { isConnected: () => true };
  const page = {
    isClosed: () => false,
    context: () => ({ browser: () => browser }),
    async evaluate() {
      return { width: 1280, height: 3200 };
    },
    async screenshot(options) {
      calls.push({ ...options });
      if (options.fullPage) {
        throw new Error('page.screenshot: Timeout 6500ms exceeded.');
      }
      return Buffer.from('viewport-fallback-png');
    },
  };

  const artifact = await recorder.captureScreenshot(page, {
    fullPage: true,
    timeout: 10_000,
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].fullPage, true);
  assert.ok(calls[0].timeout > 0 && calls[0].timeout < 10_000);
  assert.equal(calls[1].fullPage, false);
  assert.ok(calls[1].timeout > 0 && calls[1].timeout <= 10_000);
  assert.equal(artifact.status, 'degraded');
  assert.match(artifact.error ?? '', /FULL_PAGE_SCREENSHOT_DOWNGRADED/);
  assert.equal(artifact.bytes, Buffer.byteLength('viewport-fallback-png'));
});

test('SessionRecorder.captureScreenshot does not retry viewport fallback when browser dies mid-capture', async () => {
  let connected = true;
  const calls = [];
  const context = new EventEmitter();
  context.browser = () => ({ isConnected: () => connected });
  context.pages = () => [page];
  context.exposeBinding = async () => {};
  context.close = async () => {};

  const page = new EventEmitter();
  page.url = () => 'https://app.example.test/dashboard';
  page.isClosed = () => false;
  page.context = () => context;
  page.frames = () => [page];
  page.evaluate = async (callback) => {
    if (callback.toString().includes('scrollWidth')) {
      return { width: 1280, height: 2400 };
    }
    return [];
  };
  page.screenshot = async (options) => {
    calls.push({ ...options });
    connected = false;
    throw new Error('Target page, context or browser has been closed');
  };

  const session = new BrowserSessionImpl(
    randomUUID(),
    {
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: ['https://app.example.test'],
    },
    context,
    page,
    randomUUID(),
  );
  try {
    await assert.rejects(
      () => session.captureScreenshot({ fullPage: true }),
      (error) => error.message === STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].fullPage, true);
  } finally {
    await session.close();
  }
});

test('degraded viewport fallback still enforces F3 cross-origin drift artifact discard', async () => {
  let currentUrl = 'https://app.example.test/report';
  const discarded = [];
  const context = new EventEmitter();
  context.browser = () => ({ isConnected: () => true });
  context.pages = () => [page];
  context.exposeBinding = async () => {};
  context.close = async () => {};

  const page = new EventEmitter();
  page.url = () => currentUrl;
  page.isClosed = () => false;
  page.context = () => context;
  page.frames = () => [page];
  page.evaluate = async (callback) => {
    if (callback.toString().includes('scrollWidth')) {
      return { width: 1280, height: 2400 };
    }
    return [];
  };
  page.screenshot = async (options) => {
    if (options.fullPage) {
      throw new Error('full-page timeout');
    }
    // Cross-origin drift during fallback viewport capture.
    currentUrl = 'https://evil.example.test/phish';
    return Buffer.from('drifted-png');
  };

  const session = new BrowserSessionImpl(
    randomUUID(),
    {
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: ['https://app.example.test'],
    },
    context,
    page,
    randomUUID(),
  );
  const originalDiscard = session.recorder.discardScreenshotArtifact.bind(
    session.recorder,
  );
  session.recorder.discardScreenshotArtifact = (artifact) => {
    discarded.push(artifact);
    originalDiscard(artifact);
  };
  try {
    await assert.rejects(
      () => session.captureScreenshot({ fullPage: true }),
      (error) => error.code === STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
    );
    assert.equal(discarded.length, 1);
    assert.equal(discarded[0].status, 'degraded');
  } finally {
    await session.close();
  }
});
