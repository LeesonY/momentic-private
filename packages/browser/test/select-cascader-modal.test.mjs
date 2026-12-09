import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { validateContract } from '@localqa/contracts';
import { BrowserSessionImpl, captureBrowserSnapshot } from '../dist/index.js';

const ORIGIN = 'https://fixture.test';
const SCOPE = `${ORIGIN}/page`;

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
    async run(operation) {
      let done = false;
      void operation.then(
        () => (done = true),
        () => (done = true),
      );
      for (let ms = 0; ms <= 9000; ms += 25) {
        await new Promise(setImmediate);
        if (done) return operation;
        t.mock.timers.tick(25);
      }
      assert.fail('operation did not complete within 9000 virtual ms');
    },
  };
}

/**
 * Protocol double around real BrowserSessionImpl + ToolExecutor + selectCustomOption.
 * Tracks exact snapshot capture counts and stateVersion transitions without Chromium.
 */
async function selectSessionFixture(t, scenario) {
  const clock = virtualClock(t);
  const context = new EventEmitter();
  context.close = async () => context.emit('close');
  let snapshotCaptures = 0;
  let openClicks = 0;
  let chooseClicks = 0;
  let directClicks = 0;
  let opened = false;

  const element = {
    isConnected: true,
    localName: 'div',
    tagName: 'DIV',
    closest: (sel) =>
      scenario === 'cascader' && sel === '.el-cascader' ? element : null,
    matches: () => false,
    getAttribute: () => null,
  };
  const option = {
    isConnected: true,
    localName: 'li',
    tagName: 'LI',
    closest: () => null,
    matches: () => false,
    getAttribute: () => null,
  };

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

  const choice = Object.assign(new Handle(option), {
    async click() {
      chooseClicks++;
      if (scenario === 'choose-timeout') {
        throw new Error('elementHandle.click: Timeout 2000ms exceeded.');
      }
    },
  });

  const surface = Object.assign(new Handle(element), {
    isEnabled: async () => true,
    isEditable: async () => true,
    isVisible: async () => true,
    getAttribute: async () => null,
    async click(opts) {
      if (opts && opts.timeout === 15000) {
        directClicks++;
        return;
      }
      openClicks++;
      opened = true;
    },
    async press() {
      opened = false;
    },
  });

  surface.evaluateHandle = async () => {
    if (scenario === 'cascader' || scenario === 'unsupported') {
      return new Handle(null);
    }
    return new Handle({
      alreadyOpen: false,
      trigger: element,
      isOpen: () => opened,
      dismissTarget: () => element,
      inspectClick: (phase) => ({
        kind: 'safe',
        target: {
          role: phase === 'open' ? 'combobox' : 'option',
          name: phase === 'open' ? '业务分类' : '目标项',
          text: phase === 'open' ? '' : '目标项',
        },
      }),
      guardClick: () => ({ outcome: () => null, stop() {} }),
      findOption: () => {
        if (!opened) return { kind: 'no_popup', element: null };
        if (scenario === 'missing') return { kind: 'no_option', element: null };
        if (scenario === 'disabled') return { kind: 'disabled', element: null };
        return { kind: 'found', element: option };
      },
      applied: () => false,
    });
  };

  const node = {
    nodeId: 'testid_select_surface',
    frameId: 'main',
    role: 'combobox',
    name: '业务分类',
    text: '',
    visible: true,
    enabled: true,
    bounds: { left: 10, top: 10, width: 160, height: 32 },
  };
  const locator = () => ({
    evaluateAll: async (fn) => fn([element], element),
    count: async () => 1,
  });
  const frame = {
    url: () => SCOPE,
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
              results: [node],
              truncated: false,
              modalBlocksSubframes: false,
              byNodeId: new Map([[node.nodeId, element]]),
            }
          : { changed: () => false, enterButton: () => null, stop() {} },
      );
    },
  };
  const page = Object.assign(new EventEmitter(), {
    url: () => SCOPE,
    context: () => context,
    title: async () => {
      snapshotCaptures++;
      return 'Fixture Page';
    },
    viewportSize: () => ({ width: 1280, height: 720 }),
    frames: () => [frame],
    mainFrame: () => frame,
    isClosed: () => false,
    async evaluateHandle() {
      return new Handle({
        state: () => ({
          structural: 0,
          lastAt: 0,
          now: clock.now(),
          sameDocument: true,
        }),
        stop() {},
      });
    },
    async evaluate(fn, handle) {
      return fn(handle.value);
    },
  });
  context.pages = () => [page];

  const session = new BrowserSessionImpl(
    randomUUID(),
    {
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: [ORIGIN],
      mode: 'non_submitting',
    },
    context,
    page,
    randomUUID(),
  );
  t.after(() => session.close());
  const initial = await session.getSnapshot({ forceFresh: true });
  return {
    clock,
    session,
    initial,
    target: {
      pageId: initial.pageId,
      frameId: 'main',
      snapshotId: initial.snapshotId,
      nodeId: node.nodeId,
    },
    counters: () => ({
      snapshotCaptures,
      openClicks,
      chooseClicks,
      directClicks,
    }),
  };
}

test('P23 #7: pre-dispatch select_option rejections reuse currentSnapshot without advancing stateVersion so next click has 0 VERSION_CONFLICT', async (t) => {
  for (const scenario of ['cascader', 'unsupported']) {
    await t.test(scenario, async (st) => {
      const { clock, session, initial, target, counters } =
        await selectSessionFixture(st, scenario);
      assert.equal(counters().snapshotCaptures, 1);

      const refused = await clock.run(
        session.executeTool({
          name: 'select_option',
          args: { target, value: '安全运营' },
        }),
      );
      assert.equal(refused.status, 'failed');
      assert.equal(refused.reasonCode, 'SELECT_TARGET_UNSUPPORTED');
      assert.equal(typeof refused.data.reason, 'string');
      assert.equal(
        counters().snapshotCaptures,
        1,
        'no fresh snapshot captured when no browser input was dispatched',
      );
      assert.equal(counters().openClicks, 0);
      assert.equal(refused.data.snapshot.snapshotId, initial.snapshotId);
      assert.equal(refused.data.snapshot.stateVersion, initial.stateVersion);

      const cached = await session.getSnapshot();
      assert.equal(cached.snapshotId, initial.snapshotId);
      assert.equal(cached.stateVersion, initial.stateVersion);

      // Immediately click using the ORIGINAL pre-refusal snapshotId: zero VERSION_CONFLICT.
      const clicked = await clock.run(
        session.executeTool({
          name: 'click',
          args: { target },
        }),
      );
      assert.equal(clicked.status, 'succeeded', clicked.reasonCode ?? '');
      assert.equal(clicked.reasonCode, null);
      assert.equal(counters().directClicks, 1);
      assert.equal(clicked.data.stateVersion, initial.stateVersion + 1);
    });
  }
});

test('P23 #7: post-dispatch select_option failures (OPTION_NOT_FOUND, TARGET_DISABLED, ACTION_TIMEOUT) re-capture and return fresh snapshot in data.snapshot', async (t) => {
  for (const [scenario, expectedCode] of [
    ['missing', 'OPTION_NOT_FOUND'],
    ['disabled', 'TARGET_DISABLED'],
    ['choose-timeout', 'ACTION_TIMEOUT'],
  ]) {
    await t.test(scenario, async (st) => {
      const { clock, session, initial, target, counters } =
        await selectSessionFixture(st, scenario);
      const res = await clock.run(
        session.executeTool({
          name: 'select_option',
          args: { target, value: '目标项' },
        }),
      );
      assert.equal(res.status, 'failed');
      assert.equal(res.reasonCode, expectedCode);
      assert.equal(typeof res.data.reason, 'string');
      assert.equal(counters().openClicks, 1);
      assert.equal(
        counters().snapshotCaptures,
        2,
        'dispatched failure re-captures a fresh snapshot',
      );
      assert.notEqual(res.data.snapshot.snapshotId, initial.snapshotId);
      assert.equal(res.data.snapshot.stateVersion, initial.stateVersion + 1);

      // Session cache matches returned fresh snapshot; next click with fresh snapshot succeeds.
      const cached = await session.getSnapshot();
      assert.equal(cached.snapshotId, res.data.snapshot.snapshotId);
      const clicked = await clock.run(
        session.executeTool({
          name: 'click',
          args: {
            target: {
              ...target,
              snapshotId: res.data.snapshot.snapshotId,
            },
          },
        }),
      );
      assert.equal(clicked.status, 'succeeded', clicked.reasonCode ?? '');
    });
  }
});

/**
 * Lightweight pure-Node DOM double that executes the real extractNodesFromFrame
 * browser function inside node:vm for Problem #10 (el-cascader + modal scoping).
 */
function createDomSnapshotDouble({
  buildTree,
  activeElementRef,
  hasChildFrame = false,
}) {
  let docOrder = 0;

  function matchesSimple(el, rawRule) {
    let rule = rawRule.trim();
    if (!rule) return false;
    if (rule === '*') return true;
    const negations = [...rule.matchAll(/:not\(([^)]+)\)/g)];
    for (const m of negations) {
      if (matchesSelector(el, m[1])) return false;
      rule = rule.replace(m[0], '');
    }
    if (rule.includes(':modal')) {
      if (!el.isModalTopLayer) return false;
      rule = rule.replace(':modal', '');
    }
    if (rule.includes(':popover-open')) {
      if (!el.isPopoverOpen) return false;
      rule = rule.replace(':popover-open', '');
    }
    if (rule.includes(':checked')) {
      if (!el.checked) return false;
      rule = rule.replace(':checked', '');
    }
    if (rule.includes(':disabled')) {
      if (!el.disabled) return false;
      rule = rule.replace(':disabled', '');
    }
    for (const m of [
      ...rule.matchAll(/\[([^=\]]+)(?:="([^"]*)")?(?:\s+i)?\]/g),
    ]) {
      const attrName = m[1].trim();
      const expected = m[2];
      const actual = el.getAttribute(attrName);
      if (actual === null) return false;
      if (
        expected !== undefined &&
        actual.toLowerCase() !== expected.toLowerCase()
      )
        return false;
      rule = rule.replace(m[0], '');
    }
    const classes = [...rule.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
    for (const cls of classes) {
      if (!el.classList.includes(cls)) return false;
    }
    rule = rule.replace(/\.[\w-]+/g, '').trim();
    if (rule && rule !== el.tagName.toLowerCase()) return false;
    return true;
  }

  function matchesPart(el, part) {
    const trimmed = part.trim();
    if (!trimmed) return false;
    if (trimmed.includes('>')) {
      const segs = trimmed
        .split('>')
        .map((s) => s.trim())
        .filter(Boolean);
      if (!matchesSimple(el, segs[segs.length - 1])) return false;
      let cur = el.parentElement;
      for (let i = segs.length - 2; i >= 0; i--) {
        if (segs[i] === ':scope') return true;
        if (!cur || !matchesSimple(cur, segs[i])) return false;
        cur = cur.parentElement;
      }
      return true;
    }
    const parts = trimmed.split(/\s+/).filter(Boolean);
    if (parts.length === 1) return matchesSimple(el, parts[0]);
    if (!matchesSimple(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchesSimple(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }

  function matchesSelector(el, selector) {
    return selector.split(',').some((part) => matchesPart(el, part));
  }

  class Element {
    constructor(tagName, props = {}, children = []) {
      this.tagName = tagName.toUpperCase();
      this.attributes = { ...(props.attrs ?? {}) };
      this.classList = (props.classes ?? '').split(/\s+/).filter(Boolean);
      this.style = {
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        position: 'static',
        zIndex: 'auto',
        pointerEvents: 'auto',
        ...(props.style ?? {}),
      };
      this.type = props.type ?? this.attributes.type ?? '';
      this.checked = Boolean(props.checked);
      this.disabled = Boolean(props.disabled);
      this.readOnly = Boolean(props.readOnly);
      this.value = props.value ?? '';
      this.placeholder = this.attributes.placeholder ?? '';
      this.isModalTopLayer = Boolean(props.modalTopLayer);
      this.isPopoverOpen = Boolean(props.popoverOpen);
      this.rect = props.rect ?? { left: 10, top: 10, width: 120, height: 32 };
      this.parentElement = null;
      this.parentNode = null;
      this.children = [];
      this.childNodes = [];
      this.isConnected = true;
      this._order = ++docOrder;
      if (props.text) {
        this.childNodes.push({ nodeType: 3, nodeValue: props.text });
      }
      for (const child of children) this.append(child);
    }
    append(child) {
      child.parentElement = this;
      child.parentNode = this;
      this.children.push(child);
      this.childNodes.push(child);
    }
    get textContent() {
      return this.childNodes
        .map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent))
        .join('');
    }
    get innerText() {
      return this.textContent;
    }
    getAttribute(key) {
      return Object.prototype.hasOwnProperty.call(this.attributes, key)
        ? this.attributes[key]
        : null;
    }
    hasAttribute(key) {
      return this.getAttribute(key) !== null;
    }
    getRootNode() {
      return document;
    }
    matches(selector) {
      return matchesSelector(this, selector);
    }
    closest(selector) {
      if (this.matches(selector)) return this;
      for (let cur = this.parentElement; cur; cur = cur.parentElement) {
        if (cur.matches(selector)) return cur;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (selector === '*' || child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    getBoundingClientRect() {
      if (this.style.display === 'none' || this.hasAttribute('hidden'))
        return { left: 0, top: 0, width: 0, height: 0 };
      return this.rect;
    }
    checkVisibility() {
      const hiddenSelf = (node) =>
        node.hasAttribute('hidden') ||
        node.style.display === 'none' ||
        node.style.visibility === 'hidden' ||
        node.style.opacity === '0';
      if (hiddenSelf(this)) return false;
      for (let cur = this.parentElement; cur; cur = cur.parentElement) {
        if (hiddenSelf(cur)) return false;
      }
      return true;
    }
    compareDocumentPosition(other) {
      return this._order < other._order
        ? 4
        : this._order > other._order
          ? 2
          : 0;
    }
  }
  class HTMLInputElement extends Element {}
  class HTMLButtonElement extends Element {}
  class HTMLSelectElement extends Element {}
  class HTMLTextAreaElement extends Element {}

  const h = (tag, props = {}, ...children) => {
    const lower = tag.toLowerCase();
    const Ctor =
      lower === 'input'
        ? HTMLInputElement
        : lower === 'button'
          ? HTMLButtonElement
          : lower === 'select'
            ? HTMLSelectElement
            : lower === 'textarea'
              ? HTMLTextAreaElement
              : Element;
    return new Ctor(tag, props, children);
  };

  const body = h('body');
  const html = h('html', {}, body);
  const refs = buildTree(h, body) ?? {};

  const document = {
    baseURI: SCOPE,
    documentElement: html,
    body,
    activeElement: activeElementRef ? activeElementRef(refs) : body,
    querySelectorAll: (selector) => html.querySelectorAll(selector),
  };

  const dom = createContext({
    document,
    window: {
      getComputedStyle: (el) => el.style,
    },
    Element,
    HTMLInputElement,
    HTMLButtonElement,
    HTMLSelectElement,
    HTMLTextAreaElement,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  });

  const makeFrame = (url, name, isChild = false) => ({
    url: () => url,
    name: () => name,
    async evaluateHandle(fn, args) {
      if (isChild) {
        return {
          value: args
            ? {
                results: [
                  {
                    nodeId: 'testid_iframe_bg_btn',
                    frameId: 'frame-1-child',
                    role: 'button',
                    name: '子帧背景按钮',
                    text: '子帧背景按钮',
                    visible: true,
                    enabled: true,
                    bounds: { left: 0, top: 0, width: 100, height: 30 },
                    isSensitive: false,
                  },
                ],
                truncated: false,
                modalBlocksSubframes: false,
                byNodeId: new Map(),
              }
            : { changed: () => false, enterButton: () => null, stop() {} },
          evaluate: async (inspect, handle) =>
            inspect(this.value, handle?.value),
          dispose: async () => {},
        };
      }
      const value = runInContext(`(${fn})`, dom)(args);
      return {
        value,
        evaluate: async (inspect, handle) => inspect(value, handle?.value),
        dispose: async () => {},
      };
    },
  });

  const mainFrame = makeFrame(SCOPE, '', false);
  const childFrame = makeFrame(`${ORIGIN}/child`, 'child', true);
  return {
    url: () => SCOPE,
    title: async () => 'DOM Double',
    viewportSize: () => ({ width: 1280, height: 720 }),
    frames: () => (hasChildFrame ? [mainFrame, childFrame] : [mainFrame]),
    mainFrame: () => mainFrame,
    isClosed: () => false,
  };
}

test('P23 #10A: snapshot.ts marks el-cascader in-active-path, in-checked-path, and embedded checked radio/checkbox as selected: true without false positives', async () => {
  const page = createDomSnapshotDouble({
    buildTree(h, body) {
      const panel = h(
        'div',
        {
          classes: 'el-popper el-cascader__dropdown',
          attrs: { role: 'tooltip' },
        },
        h(
          'div',
          { classes: 'el-cascader-panel' },
          h(
            'ul',
            { classes: 'el-cascader-menu__list' },
            // 1. Active path node with unchecked radio (node is selected; unchecked radio is NOT)
            h(
              'li',
              {
                classes: 'el-cascader-node in-active-path',
                attrs: { role: 'menuitem', 'data-testid': 'cas-active-path' },
              },
              h(
                'label',
                {
                  classes: 'el-radio',
                  attrs: {
                    role: 'radio',
                    'aria-checked': 'false',
                    'data-testid': 'cas-unchecked-radio-label',
                  },
                },
                h('input', {
                  type: 'radio',
                  checked: false,
                  attrs: { 'data-testid': 'cas-unchecked-radio' },
                }),
              ),
              h('span', {
                classes: 'el-cascader-node__label',
                text: '安全运营',
              }),
            ),
            // 2. Checked path ancestor
            h(
              'li',
              {
                classes: 'el-cascader-node in-checked-path',
                attrs: { role: 'menuitem', 'data-testid': 'cas-checked-path' },
              },
              h('span', {
                classes: 'el-cascader-node__label',
                text: '平台能力',
              }),
            ),
            // 3. Embedded checked radio without in-active-path class
            h(
              'li',
              {
                classes: 'el-cascader-node',
                attrs: { role: 'menuitem', 'data-testid': 'cas-radio-checked' },
              },
              h(
                'label',
                { classes: 'el-radio is-checked' },
                h('input', {
                  type: 'radio',
                  checked: true,
                  attrs: { 'data-testid': 'cas-radio-input' },
                }),
              ),
              h('span', {
                classes: 'el-cascader-node__label',
                text: '威胁检测',
              }),
            ),
            // 4. Embedded checked checkbox without in-checked-path class
            h(
              'li',
              {
                classes: 'el-cascader-node',
                attrs: {
                  role: 'menuitem',
                  'data-testid': 'cas-checkbox-checked',
                },
              },
              h(
                'label',
                { classes: 'el-checkbox is-checked' },
                h('input', {
                  type: 'checkbox',
                  checked: true,
                  attrs: { 'data-testid': 'cas-checkbox-input' },
                }),
              ),
              h('span', {
                classes: 'el-cascader-node__label',
                text: '告警研判',
              }),
            ),
            // 5. Completely unselected sibling
            h(
              'li',
              {
                classes: 'el-cascader-node',
                attrs: { role: 'menuitem', 'data-testid': 'cas-unselected' },
              },
              h(
                'label',
                { classes: 'el-checkbox' },
                h('input', { type: 'checkbox', checked: false }),
              ),
              h('span', { classes: 'el-cascader-node__label', text: '未选项' }),
            ),
          ),
        ),
      );
      body.append(panel);
    },
  });

  const snap = await captureBrowserSnapshot(page, { pageId: randomUUID() });
  assert.equal(validateContract('BrowserSnapshot', snap).success, true);
  const byId = (id) => snap.nodes.find((n) => n.nodeId === `testid_${id}`);

  assert.equal(byId('cas-active-path')?.selected, true);
  assert.equal(byId('cas-checked-path')?.selected, true);
  assert.equal(byId('cas-radio-checked')?.selected, true);
  assert.equal(byId('cas-radio-input')?.selected, true);
  assert.equal(byId('cas-checkbox-checked')?.selected, true);
  assert.equal(byId('cas-checkbox-input')?.selected, true);
  assert.equal(byId('cas-unselected')?.selected, undefined);
  assert.equal(
    byId('cas-unchecked-radio')?.selected,
    undefined,
    'unchecked radio inside in-active-path node must not inherit selected',
  );
  assert.equal(
    byId('cas-unchecked-radio-label')?.selected,
    undefined,
    'unchecked aria-checked=false radio label must not inherit selected',
  );
});

test('P23 #10B: active .el-overlay modal suppresses background controls/subframes/lower poppers while keeping modal controls and higher teleported poppers visible', async () => {
  const page = createDomSnapshotDouble({
    hasChildFrame: true,
    activeElementRef: (refs) => refs.bgButton,
    buildTree(h, body) {
      const bgButton = h('button', {
        attrs: { type: 'button', 'data-testid': 'bg-btn' },
        text: '背景导出',
      });
      const sidebarMenu = h(
        'ul',
        { attrs: { role: 'menu' }, style: { position: 'static' } },
        h('li', {
          attrs: { role: 'menuitem', 'data-testid': 'bg-sidebar-item' },
          text: '侧边菜单',
        }),
      );
      const staleLowerPopper = h(
        'div',
        {
          classes: 'el-popper el-select__popper',
          style: { position: 'fixed', zIndex: '2005' },
        },
        h(
          'div',
          { classes: 'el-select-dropdown' },
          h('li', {
            classes: 'el-select-dropdown__item',
            attrs: { 'data-testid': 'stale-lower-opt' },
            text: '旧背景选项',
          }),
        ),
      );
      const modalOverlay = h(
        'div',
        {
          classes: 'el-overlay',
          style: { position: 'fixed', zIndex: '2015' },
        },
        h(
          'div',
          {
            classes: 'el-dialog',
            attrs: {
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': '生成报表',
            },
          },
          h('button', {
            attrs: { type: 'button', 'data-testid': 'modal-submit' },
            text: '确认生成',
          }),
        ),
      );
      const higherPopper = h(
        'div',
        {
          classes: 'el-popper el-select__popper',
          style: { position: 'fixed', zIndex: '2016' },
        },
        h(
          'div',
          { classes: 'el-select-dropdown' },
          h('li', {
            classes: 'el-select-dropdown__item',
            attrs: { 'data-testid': 'modal-select-opt' },
            text: 'PDF 报表',
          }),
        ),
      );
      const higherToast = h('div', {
        classes: 'el-message',
        attrs: { role: 'alert', 'data-testid': 'modal-toast' },
        style: { position: 'fixed', zIndex: '2020' },
        text: '请选择时间范围',
      });
      body.append(h('main', {}, bgButton, sidebarMenu));
      body.append(staleLowerPopper);
      body.append(modalOverlay);
      body.append(higherPopper);
      body.append(higherToast);
      return { bgButton };
    },
  });

  const snap = await captureBrowserSnapshot(page, { pageId: randomUUID() });
  assert.equal(validateContract('BrowserSnapshot', snap).success, true);
  const ids = new Set(snap.nodes.map((n) => n.nodeId));

  assert.equal(ids.has('testid_bg-btn'), false, 'background button suppressed');
  assert.equal(
    ids.has('testid_bg-sidebar-item'),
    false,
    'static sidebar menu suppressed',
  );
  assert.equal(
    ids.has('testid_stale-lower-opt'),
    false,
    'lower z-index popper suppressed',
  );
  assert.equal(
    ids.has('testid_iframe_bg_btn'),
    false,
    'background iframe suppressed',
  );
  assert.equal(ids.has('testid_modal-submit'), true, 'modal control preserved');
  assert.equal(
    ids.has('testid_modal-select-opt'),
    true,
    'higher teleported popper preserved',
  );
  assert.equal(
    ids.has('testid_modal-toast'),
    true,
    'higher toast alert preserved',
  );
  assert.ok(
    snap.nodes.some((n) => n.role === 'dialog' && n.visible),
    'active dialog role remains visible for activeModalLabel()',
  );
});

test('P23 #10B: stacked modals expose only the topmost modal; non-modal <dialog open> and click-through/hidden overlays do not suppress background', async () => {
  // 1. Stacked modals: message box (z-index 2020) over dialog (z-index 2015)
  const stackedPage = createDomSnapshotDouble({
    buildTree(h, body) {
      body.append(
        h('button', { attrs: { 'data-testid': 'bg-btn' }, text: '背景' }),
      );
      body.append(
        h(
          'div',
          {
            classes: 'el-overlay',
            style: { position: 'fixed', zIndex: '2015' },
          },
          h(
            'div',
            {
              classes: 'el-dialog',
              attrs: { role: 'dialog', 'aria-modal': 'true' },
            },
            h('button', {
              attrs: { 'data-testid': 'modal-1-btn' },
              text: '一级弹窗',
            }),
          ),
        ),
      );
      body.append(
        h(
          'div',
          {
            classes: 'el-overlay is-message-box',
            style: { position: 'fixed', zIndex: '2020' },
          },
          h(
            'div',
            {
              classes: 'el-message-box',
              attrs: { role: 'dialog', 'aria-modal': 'true' },
            },
            h('button', {
              attrs: { 'data-testid': 'modal-2-btn' },
              text: '二级确认',
            }),
          ),
        ),
      );
    },
  });
  const stackedSnap = await captureBrowserSnapshot(stackedPage, {
    pageId: randomUUID(),
  });
  const stackedIds = new Set(stackedSnap.nodes.map((n) => n.nodeId));
  assert.equal(stackedIds.has('testid_bg-btn'), false);
  assert.equal(stackedIds.has('testid_modal-1-btn'), false);
  assert.equal(stackedIds.has('testid_modal-2-btn'), true);

  // 2. Non-modal <dialog open>, hidden .el-overlay, and pointer-events:none overlay
  const nonModalPage = createDomSnapshotDouble({
    buildTree(h, body) {
      body.append(
        h('button', {
          attrs: { 'data-testid': 'bg-visible-btn' },
          text: '主操作',
        }),
      );
      body.append(
        h(
          'dialog',
          { attrs: { open: '' }, modalTopLayer: false },
          h('button', {
            attrs: { 'data-testid': 'non-modal-dlg-btn' },
            text: '非模态',
          }),
        ),
      );
      body.append(
        h(
          'div',
          {
            classes: 'el-overlay',
            style: { display: 'none', position: 'fixed', zIndex: '2015' },
          },
          h('div', { classes: 'el-dialog' }, h('button', { text: '已关闭' })),
        ),
      );
      body.append(
        h(
          'div',
          {
            classes: 'el-overlay',
            style: { position: 'fixed', zIndex: '2015', pointerEvents: 'none' },
          },
          h(
            'div',
            {
              classes: 'el-dialog',
              attrs: { role: 'dialog', 'aria-modal': 'true' },
            },
            h('button', {
              attrs: { 'data-testid': 'click-through-btn' },
              text: '浮窗',
            }),
          ),
        ),
      );
    },
  });
  const nonModalSnap = await captureBrowserSnapshot(nonModalPage, {
    pageId: randomUUID(),
  });
  const nonModalIds = new Set(nonModalSnap.nodes.map((n) => n.nodeId));
  assert.equal(nonModalIds.has('testid_bg-visible-btn'), true);
  assert.equal(nonModalIds.has('testid_non-modal-dlg-btn'), true);
  assert.equal(nonModalIds.has('testid_click-through-btn'), true);

  // 3. Native top-layer dialog:modal suppresses background
  const topLayerPage = createDomSnapshotDouble({
    buildTree(h, body) {
      body.append(
        h('button', { attrs: { 'data-testid': 'bg-btn' }, text: '背景按钮' }),
      );
      body.append(
        h(
          'dialog',
          { attrs: { open: '' }, modalTopLayer: true },
          h('button', {
            attrs: { 'data-testid': 'top-layer-ok' },
            text: '顶层确定',
          }),
        ),
      );
    },
  });
  const topLayerSnap = await captureBrowserSnapshot(topLayerPage, {
    pageId: randomUUID(),
  });
  const topLayerIds = new Set(topLayerSnap.nodes.map((n) => n.nodeId));
  assert.equal(topLayerIds.has('testid_bg-btn'), false);
  assert.equal(topLayerIds.has('testid_top-layer-ok'), true);
});

const OBSERVATION_TEXT_ROLES = new Set([
  'statictext',
  'paragraph',
  'label',
  'cell',
  'listitem',
  'alert',
  'status',
  'log',
  'tooltip',
]);

/** Mirrors apps/worker/src/observation-text-diff.ts textChanges() semantics. */
function computeTextChanges(before, after) {
  const keysOf = (snap) => {
    const byId = new Map(snap.nodes.map((node) => [node.nodeId, node]));
    const map = new Map();
    for (const node of snap.nodes) {
      if (!node.visible || !OBSERVATION_TEXT_ROLES.has(node.role)) continue;
      const text = (node.name || node.text).replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const owner = node.relatedNodeId
        ? (byId.get(node.relatedNodeId)?.name.trim() ?? '')
        : '';
      const key = `${owner}\u0000${text}`;
      map.set(key, owner ? `${text}（${owner}）` : text);
    }
    return map;
  };
  const prev = keysOf(before);
  const next = keysOf(after);
  return {
    appeared: [...next]
      .filter(([key]) => !prev.has(key))
      .map(([, label]) => label),
    disappeared: [...prev]
      .filter(([key]) => !next.has(key))
      .map(([, label]) => label),
  };
}

test('P23 D1: opening a blocking modal on a list/table page suppresses background controls while retaining background text so textChanges never marks rows disappeared or newly appeared on close', async () => {
  const buildListPage = (modalKind) =>
    createDomSnapshotDouble({
      buildTree(h, body) {
        const table = h(
          'table',
          {},
          h(
            'tbody',
            {},
            h(
              'tr',
              {},
              h('td', { text: '订单-1001' }),
              h('td', { text: '待审核' }),
              h(
                'td',
                {},
                h('button', {
                  attrs: { type: 'button', 'data-testid': 'row-del-1' },
                  text: '删除',
                }),
                h('a', {
                  attrs: { href: '/orders/1001', 'data-testid': 'row-link-1' },
                  text: '查看详情',
                }),
              ),
            ),
            h(
              'tr',
              {},
              h('td', {}, h('div', { classes: 'cell', text: '订单-1002' })),
              h('td', {}, h('div', { classes: 'cell', text: '已通过' })),
              h(
                'td',
                {},
                h('button', {
                  attrs: { type: 'button', 'data-testid': 'row-del-2' },
                  text: '删除',
                }),
              ),
            ),
          ),
        );
        const summary = h('p', { text: '共 2 条订单记录' });
        const ariaCell = h('div', {
          attrs: { role: 'cell' },
          text: 'ARIA 行数据',
        });
        const statusBanner = h(
          'div',
          { attrs: { role: 'status' } },
          h('span', { text: '数据已同步' }),
        );
        const sidebar = h(
          'ul',
          { attrs: { role: 'menu' } },
          h('li', {
            attrs: { role: 'menuitem', 'data-testid': 'bg-sidebar-menu' },
            text: '订单列表',
          }),
        );
        body.append(
          h('main', {}, table, summary, ariaCell, statusBanner, sidebar),
        );

        if (modalKind === 'el-overlay') {
          body.append(
            h(
              'div',
              {
                classes: 'el-overlay',
                style: { position: 'fixed', zIndex: '2015' },
              },
              h(
                'div',
                {
                  classes: 'el-dialog',
                  attrs: {
                    role: 'dialog',
                    'aria-modal': 'true',
                    'aria-label': '删除确认',
                  },
                },
                h('p', { text: '确定要删除订单-1001 吗？' }),
                h('button', {
                  attrs: { type: 'button', 'data-testid': 'modal-confirm' },
                  text: '确定删除',
                }),
                h('button', {
                  attrs: { type: 'button', 'data-testid': 'modal-cancel' },
                  text: '取消',
                }),
              ),
            ),
          );
        } else if (modalKind === 'native-dialog') {
          body.append(
            h(
              'dialog',
              { attrs: { open: '' }, modalTopLayer: true },
              h('p', { text: '确定要删除订单-1001 吗？' }),
              h('button', {
                attrs: { type: 'button', 'data-testid': 'modal-confirm' },
                text: '确定删除',
              }),
            ),
          );
        }
      },
    });

  const beforeSnap = await captureBrowserSnapshot(buildListPage('none'), {
    pageId: randomUUID(),
  });
  assert.equal(validateContract('BrowserSnapshot', beforeSnap).success, true);

  for (const modalKind of ['el-overlay', 'native-dialog']) {
    const modalSnap = await captureBrowserSnapshot(buildListPage(modalKind), {
      pageId: beforeSnap.pageId,
    });
    assert.equal(validateContract('BrowserSnapshot', modalSnap).success, true);
    const ids = new Set(modalSnap.nodes.map((n) => n.nodeId));

    // Background interactive controls must remain suppressed.
    assert.equal(
      ids.has('testid_row-del-1'),
      false,
      `${modalKind}: bg delete button 1 suppressed`,
    );
    assert.equal(
      ids.has('testid_row-del-2'),
      false,
      `${modalKind}: bg delete button 2 suppressed`,
    );
    assert.equal(
      ids.has('testid_row-link-1'),
      false,
      `${modalKind}: bg row link suppressed`,
    );
    assert.equal(
      ids.has('testid_bg-sidebar-menu'),
      false,
      `${modalKind}: bg sidebar menuitem suppressed`,
    );

    // Modal controls and modal text must be visible, enabled, and ordered ahead of background text.
    const modalConfirmIdx = modalSnap.nodes.findIndex(
      (n) => n.nodeId === 'testid_modal-confirm',
    );
    const modalPromptIdx = modalSnap.nodes.findIndex(
      (n) => n.text === '确定要删除订单-1001 吗？',
    );
    const bgCellIdx = modalSnap.nodes.findIndex((n) => n.text === '订单-1001');
    assert.ok(modalConfirmIdx >= 0, `${modalKind}: modal confirm visible`);
    assert.equal(modalSnap.nodes[modalConfirmIdx].enabled, true);
    assert.ok(
      modalPromptIdx > modalConfirmIdx,
      `${modalKind}: modal text kept`,
    );
    assert.equal(modalSnap.nodes[modalPromptIdx].enabled, true);
    assert.ok(
      bgCellIdx > modalPromptIdx,
      `${modalKind}: background text appears after modal controls and modal text`,
    );
    assert.equal(
      modalSnap.nodes[bgCellIdx].visible,
      true,
      `${modalKind}: background cell stays visible`,
    );
    assert.equal(
      modalSnap.nodes[bgCellIdx].enabled,
      false,
      `${modalKind}: background text is marked non-operable (enabled: false)`,
    );

    // Every background list/table text node is preserved -> textChanges reports 0 disappeared.
    const openDiff = computeTextChanges(beforeSnap, modalSnap);
    assert.deepEqual(
      openDiff.disappeared,
      [],
      `${modalKind}: opening modal must not report background rows/copy as disappeared`,
    );
    assert.deepEqual(
      openDiff.appeared,
      ['确定要删除订单-1001 吗？'],
      `${modalKind}: only new modal copy appears in textChanges`,
    );

    // Closing the modal must not report background rows as newly appeared.
    const closeDiff = computeTextChanges(modalSnap, beforeSnap);
    assert.deepEqual(
      closeDiff.appeared,
      [],
      `${modalKind}: closing modal must not report background rows as newly appeared`,
    );
    assert.deepEqual(closeDiff.disappeared, ['确定要删除订单-1001 吗？']);
  }
});

test('P23 D1 budget protection: large background table (>400 cells) never crowds out modal controls or modal text', async () => {
  const page = createDomSnapshotDouble({
    buildTree(h, body) {
      const tbody = h('tbody');
      for (let i = 0; i < 450; i++) {
        tbody.append(
          h(
            'tr',
            {},
            h('td', { text: `背景行_${i}` }),
            h(
              'td',
              {},
              h('button', {
                attrs: { type: 'button', 'data-testid': `bg-row-btn-${i}` },
                text: '行按钮',
              }),
            ),
          ),
        );
      }
      body.append(h('table', {}, tbody));
      body.append(
        h(
          'div',
          {
            classes: 'el-overlay',
            style: { position: 'fixed', zIndex: '2015' },
          },
          h(
            'div',
            {
              classes: 'el-dialog',
              attrs: {
                role: 'dialog',
                'aria-modal': 'true',
                'aria-label': '批量导出',
              },
            },
            h('p', { text: '弹窗重要提示文字' }),
            h('button', {
              attrs: { type: 'button', 'data-testid': 'modal-export-ok' },
              text: '开始导出',
            }),
          ),
        ),
      );
    },
  });

  const snap = await captureBrowserSnapshot(page, { pageId: randomUUID() });
  assert.equal(validateContract('BrowserSnapshot', snap).success, true);

  const modalBtnIdx = snap.nodes.findIndex(
    (n) => n.nodeId === 'testid_modal-export-ok',
  );
  const modalTextIdx = snap.nodes.findIndex(
    (n) => n.text === '弹窗重要提示文字',
  );
  assert.ok(modalBtnIdx >= 0, 'modal control survives despite 450 bg rows');
  assert.ok(
    modalTextIdx > modalBtnIdx,
    'modal text survives ahead of background rows',
  );
  assert.equal(snap.nodes[modalTextIdx].enabled, true);
  assert.equal(
    snap.nodes.some((n) => n.nodeId.startsWith('testid_bg-row-btn-')),
    false,
    'all 450 background row buttons remain suppressed',
  );
  const bgCells = snap.nodes.filter(
    (n) => n.role === 'cell' && n.text.startsWith('背景行_'),
  );
  assert.ok(
    bgCells.length > 0 && bgCells.length < 400,
    `background cells fill remaining text budget (got ${bgCells.length})`,
  );
});
