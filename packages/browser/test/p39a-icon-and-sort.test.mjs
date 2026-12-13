import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { validateContract } from '@localqa/contracts';
import {
  PolicyInterceptor,
  STABLE_REASON_CODES,
  captureBrowserSnapshot,
  resolveTarget,
  sameSnapshotTargetLocation,
  snapshotIsPinnedIconButton,
} from '../dist/index.js';

function createMinimalSnapshotDouble(buildTree) {
  function matchesSimple(el, rawRule) {
    let rule = rawRule.trim();
    if (!rule || rule === '*') return true;
    if (rule.includes(':not(')) {
      rule = rule.replace(/:not\(([^)]+)\)/g, (_m, inner) => {
        if (matchesSimple(el, inner)) return '__NEVER_MATCH__';
        return '';
      });
      if (rule.includes('__NEVER_MATCH__')) return false;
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
      ) {
        return false;
      }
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
      this.rect = props.rect ?? { left: 10, top: 10, width: 24, height: 24 };
      this.parentElement = null;
      this.parentNode = null;
      this.children = [];
      this.childNodes = [];
      this.isConnected = true;
      if (props.onclick) this.onclick = props.onclick;
      if (props.expandos) {
        for (const [k, v] of Object.entries(props.expandos)) {
          Object.defineProperty(this, k, {
            value: v,
            enumerable: true,
            configurable: true,
          });
        }
      }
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
      if (this.style.display === 'none' || this.hasAttribute('hidden')) {
        return { left: 0, top: 0, width: 0, height: 0 };
      }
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
  }
  class HTMLInputElement extends Element {}
  class HTMLButtonElement extends Element {}
  class HTMLSelectElement extends Element {
    get selectedOptions() {
      return this.children.filter((c) => c.tagName === 'OPTION');
    }
  }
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

  const body = h('body', {
    rect: { left: 0, top: 0, width: 1280, height: 720 },
  });
  const html = h(
    'html',
    { rect: { left: 0, top: 0, width: 1280, height: 720 } },
    body,
  );
  buildTree(h, body);

  const document = {
    URL: 'https://fixture.test/p39a',
    baseURI: 'https://fixture.test/p39a',
    documentElement: html,
    body,
    activeElement: body,
    querySelectorAll: (selector) => html.querySelectorAll(selector),
  };
  const dom = createContext({
    document,
    window: { getComputedStyle: (el) => el.style },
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
  const mainFrame = {
    url: () => 'https://fixture.test/p39a',
    name: () => '',
    replaceDocument(value = { ...document }) {
      dom.document = value;
    },
    async evaluateHandle(fn, args) {
      const value = runInContext(`(${fn})`, dom)(args);
      return {
        value,
        evaluate: async (inspect, handle) =>
          handle?.old
            ? runInContext(`(${inspect})`, dom)(value, {
                ...handle,
                old: handle.old.value,
              })
            : inspect(value, handle?.value),
        dispose: async () => {},
      };
    },
  };
  return {
    url: () => 'https://fixture.test/p39a',
    title: async () => 'P39a DOM Double',
    viewportSize: () => ({ width: 1280, height: 720 }),
    frames: () => [mainFrame],
    mainFrame: () => mainFrame,
    isClosed: () => false,
  };
}

test('P52: Element UI collapsed menus are inventoried without consuming action targets', async () => {
  const longLabel = (index) =>
    `${'超过四十字符限制的隐藏菜单项名称'.repeat(3)}-${index}`;
  assert.ok(Array.from(longLabel(0)).length > 40);
  const page = createMinimalSnapshotDouble((h, body) => {
    const trigger = h('button', {
      attrs: { id: 'more' },
      classes: 'el-dropdown-link',
      text: '更多操作',
    });
    const menu = h('ul', {
      attrs: { id: 'more-menu' },
      classes: 'el-dropdown-menu',
      style: { display: 'none' },
    });
    for (let index = 0; index < 105; index++) {
      menu.append(
        h('li', {
          attrs: { role: 'menuitem' },
          classes: 'el-dropdown-menu__item',
          text: longLabel(index),
        }),
      );
    }
    body.append(h('div', { classes: 'el-dropdown' }, trigger, menu));
    body.append(
      h('button', {
        attrs: {
          'aria-haspopup': 'menu',
          'aria-expanded': 'false',
          'aria-label': '尚未展开',
        },
      }),
    );
    body.append(
      h('button', {
        attrs: { 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
      }),
    );
    body.append(
      h('button', {
        style: { display: 'none' },
        text: '普通隐藏按钮',
      }),
    );
    const selectPopup = h(
      'div',
      { attrs: { id: 'select-popup' }, style: { display: 'none' } },
      h(
        'div',
        { attrs: { role: 'listbox' } },
        h('div', { attrs: { role: 'menuitem' }, text: '选择框选项' }),
      ),
    );
    body.append(
      h(
        'select',
        { attrs: { 'aria-owns': 'select-popup' } },
        h('option', { text: '原生选择项' }),
      ),
    );
    body.append(selectPopup);
  });
  const snapshot = await captureBrowserSnapshot(page, { pageId: randomUUID() });
  const inventory = snapshot.dropdownInventory;
  assert.ok(inventory);
  assert.equal(inventory.collapsedItems.length, 100);
  assert.equal(inventory.collapsedItemsOmitted, 5);
  assert.equal(inventory.collapsedItems[0].triggerName, '更多操作');
  assert.equal(Array.from(inventory.collapsedItems[0].name).length, 40);
  assert.ok(
    inventory.collapsedItems.every(
      (item) => Array.from(item.name).length <= 40,
    ),
  );
  assert.deepEqual(inventory.unexpandedTriggers, [
    '尚未展开',
    '未命名下拉触发器',
  ]);
  assert.equal(inventory.scanIncomplete, false);
  assert.ok(!JSON.stringify(inventory).includes('普通隐藏按钮'));
  assert.ok(!JSON.stringify(inventory).includes('选择框选项'));
  const hiddenItem = snapshot.nodes.find((node) => node.name === longLabel(0));
  assert.ok(hiddenItem);
});

test('P52: dropdown absence is inconclusive when the DOM scan hits its control cap', async () => {
  const page = createMinimalSnapshotDouble((h, body) => {
    for (let index = 0; index < 1000; index++) {
      body.append(h('button', { text: `按钮${index}` }));
    }
    body.append(
      h('button', {
        attrs: { 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
        text: '未扫描触发器',
      }),
    );
  });
  const snapshot = await captureBrowserSnapshot(page, { pageId: randomUUID() });
  assert.equal(snapshot.dropdownInventory?.scanIncomplete, true);
  assert.deepEqual(snapshot.dropdownInventory?.collapsedItems, []);
});

test('P52: ARIA ownership and labels associate only proven menus, retaining ambiguous and unlinked names', async () => {
  const page = createMinimalSnapshotDouble((h, body) => {
    const ownedTrigger = h('button', {
      attrs: { 'aria-owns': 'owned-portal' },
      text: '所属菜单',
    });
    const ownedMenu = h(
      'div',
      { attrs: { id: 'owned-portal' }, style: { display: 'none' } },
      h(
        'ul',
        { classes: 'el-dropdown-menu' },
        h('li', {
          attrs: { role: 'menuitem', 'aria-label': '只有 aria 标签的菜单项' },
          classes: 'el-dropdown-menu__item',
        }),
      ),
    );
    const labelledTrigger = h('button', {
      attrs: { id: 'labelled-trigger' },
      text: '反向标签菜单',
    });
    const labelledMenu = h(
      'div',
      {
        classes: 'ant-dropdown',
        attrs: { 'aria-labelledby': 'labelled-trigger' },
        style: { display: 'none' },
      },
      h(
        'ul',
        { classes: 'ant-dropdown-menu' },
        h('li', { attrs: { role: 'menuitem' }, text: '反向关联项' }),
      ),
    );
    const ambiguousA = h('button', {
      attrs: { 'aria-owns': 'shared-menu' },
      text: '候选操作甲',
    });
    const ambiguousB = h('button', {
      attrs: { 'aria-owns': 'shared-menu' },
      text: '候选操作乙',
    });
    const ambiguousMenu = h(
      'div',
      { attrs: { id: 'shared-menu' }, style: { display: 'none' } },
      h('li', {
        attrs: { role: 'menuitem', 'aria-label': '归属不唯一' },
      }),
    );
    const orphanMenu = h(
      'ul',
      { attrs: { role: 'menu' }, style: { display: 'none' } },
      h('li', { attrs: { role: 'menuitem' }, text: '未关联菜单项' }),
    );
    body.append(ownedTrigger);
    body.append(ownedMenu);
    body.append(labelledTrigger);
    body.append(labelledMenu);
    body.append(ambiguousA);
    body.append(ambiguousB);
    body.append(ambiguousMenu);
    body.append(orphanMenu);
    body.append(
      h('button', {
        attrs: {
          'aria-haspopup': 'menu',
          'aria-controls': 'not-rendered',
          'aria-expanded': 'false',
        },
        text: '未渲染菜单入口',
      }),
    );
    body.append(
      h('button', {
        attrs: { 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
      }),
    );
    body.append(
      h('button', {
        style: { display: 'none' },
        text: '隐藏普通按钮',
      }),
    );
    body.append(
      h(
        'div',
        { attrs: { role: 'listbox' }, style: { display: 'none' } },
        h('div', { attrs: { role: 'menuitem' }, text: '选择控件选项' }),
      ),
    );
  });
  const snapshot = await captureBrowserSnapshot(page, { pageId: randomUUID() });
  const inventory = snapshot.dropdownInventory;
  assert.ok(inventory);
  assert.ok(
    inventory.collapsedItems.some(
      (item) =>
        item.name === '只有 aria 标签的菜单项' &&
        item.triggerName === '所属菜单',
    ),
  );
  assert.ok(
    inventory.collapsedItems.some(
      (item) =>
        item.name === '反向关联项' && item.triggerName === '反向标签菜单',
    ),
  );
  assert.ok(
    inventory.collapsedItems.some(
      (item) => item.name === '归属不唯一' && item.triggerName === undefined,
    ),
  );
  assert.ok(
    inventory.collapsedItems.some(
      (item) => item.name === '未关联菜单项' && item.triggerName === undefined,
    ),
  );
  assert.ok(inventory.unexpandedTriggers.includes('未渲染菜单入口'));
  assert.ok(inventory.unexpandedTriggers.includes('未命名下拉触发器'));
  assert.ok(!JSON.stringify(inventory).includes('隐藏普通按钮'));
  assert.ok(!JSON.stringify(inventory).includes('选择控件选项'));
  assert.equal(inventory.scanIncomplete, false);
});

test('P50: a reused test ID cannot hide a changed accessible name', async () => {
  let field;
  const page = createMinimalSnapshotDouble((h, body) => {
    field = h('input', {
      type: 'text',
      attrs: { 'data-testid': 'field', 'aria-label': '编号' },
    });
    body.append(field);
  });
  const pageId = randomUUID();
  const capture = async () => {
    const snapshot = await captureBrowserSnapshot(page, { pageId });
    assert.ok(snapshot.nodes.some((n) => n.nodeId === 'testid_field'));
    return {
      pageId,
      snapshotId: snapshot.snapshotId,
      frameId: 'main',
      nodeId: 'testid_field',
    };
  };
  const original = await capture();
  assert.equal(
    await sameSnapshotTargetLocation(page, original, await capture()),
    true,
  );
  field.attributes['aria-label'] = '备注';
  assert.equal(
    await sameSnapshotTargetLocation(page, original, await capture()),
    false,
  );
});

test('P50: compare captured form positions in the page, rejecting an old document even at the same URL', async () => {
  let form, field, createField;
  const page = createMinimalSnapshotDouble((h, body) => {
    createField = () =>
      h('input', { type: 'text', attrs: { 'aria-label': '编号' } });
    field = createField();
    form = h('form', {}, field);
    field.form = form;
    form.elements = form.children;
    body.append(form);
  });
  const pageId = randomUUID();
  const capture = async () => {
    const snap = await captureBrowserSnapshot(page, { pageId });
    const node = snap.nodes.find((n) => n.name === '编号');
    assert.ok(node);
    return {
      snapshotId: snap.snapshotId,
      pageId,
      frameId: node.frameId,
      nodeId: node.nodeId,
    };
  };
  const before = await capture();
  field.isConnected = false;
  form.children.length = form.childNodes.length = 0;
  field = createField();
  field.form = form;
  form.append(field);
  const current = await capture();
  assert.equal(await sameSnapshotTargetLocation(page, before, current), true);
  const doc = field.getRootNode();
  doc.URL += '#new';
  assert.equal(await sameSnapshotTargetLocation(page, before, current), false);
  doc.URL = page.url();
  const documentBefore = doc;
  page.mainFrame().replaceDocument();
  assert.equal(await sameSnapshotTargetLocation(page, before, current), false);
  page.mainFrame().replaceDocument(documentBefore);
  field.isConnected = false;
  form.children.length = form.childNodes.length = 0;
  const other = createField();
  other.attributes['aria-label'] = '备注';
  form.append(other);
  field = createField();
  field.form = form;
  form.append(field);
  assert.equal(
    await sameSnapshotTargetLocation(page, current, await capture()),
    false,
  );
});

test('P39a: strict icon whitelist derives 搜索/清除/刷新/筛选/关闭 via CSS/DOM/Vue/React and rejects denylist + decorative icons', async () => {
  const page = createMinimalSnapshotDouble((h, body) => {
    // 1. Whitelisted clickable icons via different trigger mechanisms
    const vueSvg = h('svg', {
      rect: { left: 0, top: 0, width: 16, height: 16 },
    });
    vueSvg.__vueParentComponent = {
      type: { name: 'Search' },
      subTree: { el: vueSvg },
    };
    const vueElIcon = h(
      'div',
      {
        classes: 'toolbar-item',
        expandos: { _vei: { onClick: () => {} } },
      },
      h('el-icon', {}, vueSvg),
    );
    const vue2Refresh = h('i', {
      classes: 'el-icon-refresh-right',
      expandos: { __vue__: { $listeners: { click: () => {} } } },
    });
    const reactFilter = h('i', {
      classes: 'icon-funnel',
      expandos: { __reactProps$xyz: { onClick: () => {} } },
    });
    const pointerClose = h('span', {
      classes: 'modal-close',
      style: { cursor: 'pointer' },
    });
    const useSvgSearch = h(
      'span',
      { style: { cursor: 'pointer' } },
      h('svg', {}, h('use', { attrs: { href: '#icon-magnifier' } })),
    );
    const clearIcon = h('i', { classes: 'el-input__clear' });
    const reloadIcon = h('i', {
      classes: 'icon-reload',
      attrs: { onclick: 'reload()' },
    });
    const syncIcon = h('i', {
      classes: 'icon-sync',
      onclick: () => {},
    });

    // 2. Denylisted & decorative icons (even when cursor:pointer + onclick!)
    const forbiddenIcons = [
      h('i', {
        classes: 'el-icon-delete',
        style: { cursor: 'pointer' },
        onclick: () => {},
      }),
      h('i', {
        classes: 'icon-trash',
        style: { cursor: 'pointer' },
        onclick: () => {},
      }),
      h('i', {
        classes: 'icon-remove',
        style: { cursor: 'pointer' },
        onclick: () => {},
      }),
      h('i', {
        classes: 'icon-reset',
        style: { cursor: 'pointer' },
        onclick: () => {},
      }),
      h('i', {
        classes: 'sort-caret ascending',
        style: { cursor: 'pointer' },
        onclick: () => {},
      }),
      h(
        'span',
        { classes: 'caret-wrapper', style: { cursor: 'pointer' } },
        h('i', { classes: 'sort-caret descending' }),
      ),
      h('i', {
        classes: 'el-select__caret el-icon-arrow-down',
        style: { cursor: 'pointer' },
        onclick: () => {},
      }),
      h('i', {
        classes: 'el-cascader__arrow',
        style: { cursor: 'pointer' },
        onclick: () => {},
      }),
      h('i', {
        classes: 'el-input__validateIcon el-icon-circle-close',
        style: { cursor: 'pointer' },
        onclick: () => {},
      }),
      h('i', {
        classes: 'el-tag__close el-icon-close',
        style: { cursor: 'pointer' },
        onclick: () => {},
      }),
      h('i', {
        classes: 'el-icon-arrow-right',
        style: { cursor: 'pointer' },
        onclick: () => {},
      }),
      h('i', {
        classes: 'el-icon-info',
        style: { cursor: 'pointer' },
        onclick: () => {},
      }),
      h('i', {
        classes: 'el-icon-setting',
        style: { cursor: 'pointer' },
        onclick: () => {},
      }),
      // Whitelisted icon WITHOUT cursor:pointer and WITHOUT click binding
      h('i', { classes: 'el-icon-search' }),
      // Whitelisted icon with pointer-events: none
      h('i', {
        classes: 'el-icon-refresh',
        style: { cursor: 'pointer', pointerEvents: 'none' },
      }),
      // Oversized > 120px
      h('div', {
        classes: 'icon-search',
        style: { cursor: 'pointer' },
        rect: { left: 0, top: 0, width: 160, height: 32 },
      }),
      // Inside PRIVATE_CONTROL
      h(
        'div',
        { attrs: { 'data-sensitive': 'true' } },
        h('i', {
          classes: 'el-icon-search',
          style: { cursor: 'pointer' },
          onclick: () => {},
        }),
      ),
      // Plain CSS clearfix class `.clear` must not masquerade as icon
      h('div', {
        classes: 'clear',
        style: { cursor: 'pointer' },
        onclick: () => {},
      }),
    ];

    body.append(
      h(
        'div',
        { classes: 'toolbar' },
        vueElIcon,
        vue2Refresh,
        reactFilter,
        pointerClose,
        useSvgSearch,
        clearIcon,
        reloadIcon,
        syncIcon,
        ...forbiddenIcons,
      ),
    );
  });

  const snap = await captureBrowserSnapshot(page, { pageId: randomUUID() });
  assert.equal(validateContract('BrowserSnapshot', snap).success, true);

  const buttons = snap.nodes.filter((n) => n.role === 'button');
  assert.deepEqual(
    buttons.map((b) => b.name),
    ['搜索', '刷新', '筛选', '关闭', '搜索', '清除', '刷新', '刷新'],
  );
  for (const btn of buttons) {
    assert.equal(btn.text, '');
    assert.equal(btn.visible, true);
    assert.equal(btn.enabled, true);
    assert.equal(
      snapshotIsPinnedIconButton(snap, btn.frameId, btn.nodeId),
      true,
    );
    // Standalone icons must not attach relatedNodeId
    assert.equal(btn.relatedNodeId, undefined);
  }
  // Never emit '重置' or delete-mapped icons
  assert.equal(
    snap.nodes.some((n) => n.name === '重置'),
    false,
  );
});

test('P39a: guardrails preserve native <button> names, skip interactive ancestors, dedup subtrees, and cap icon buttons at 40 prioritizing affix icons', async () => {
  const page = createMinimalSnapshotDouble((h, body) => {
    // Native nameless <button> MUST keep button_<n>
    body.append(
      h(
        'button',
        { type: 'button' },
        h('svg', { attrs: { 'data-icon': 'search' } }),
      ),
    );
    // Existing interactive ancestors MUST skip nested icons
    body.append(
      h(
        'a',
        { attrs: { href: '/list' } },
        h('i', { classes: 'el-icon-search', style: { cursor: 'pointer' } }),
      ),
    );
    body.append(
      h(
        'div',
        { attrs: { role: 'button' } },
        h('i', { classes: 'el-icon-refresh', style: { cursor: 'pointer' } }),
      ),
    );
    body.append(
      h(
        'div',
        { attrs: { tabindex: '0' } },
        h('i', { classes: 'el-icon-filter', style: { cursor: 'pointer' } }),
      ),
    );
    body.append(
      h(
        'div',
        { classes: 'el-select' },
        h('i', { classes: 'el-icon-close', style: { cursor: 'pointer' } }),
      ),
    );

    // 55 general clickable refresh icons BEFORE input affix icons
    for (let i = 0; i < 55; i++) {
      body.append(
        h('i', {
          classes: 'el-icon-refresh',
          style: { cursor: 'pointer' },
        }),
      );
    }

    // Input affix icons at the bottom must be prioritized ahead of general icons
    body.append(
      h(
        'div',
        { classes: 'el-input' },
        h(
          'div',
          { classes: 'el-input__wrapper' },
          h('input', {
            type: 'text',
            attrs: { placeholder: '关键字' },
            rect: { left: 10, top: 10, width: 180, height: 32 },
          }),
          h(
            'span',
            { classes: 'el-input__suffix' },
            h(
              'div',
              { classes: 'suffix-box', style: { cursor: 'pointer' } },
              h('i', { classes: 'el-icon-search' }),
            ),
          ),
        ),
      ),
    );
  });

  const snap = await captureBrowserSnapshot(page, { pageId: randomUUID() });
  assert.equal(validateContract('BrowserSnapshot', snap).success, true);

  // Native <button><svg data-icon="search"/></button> keeps synthetic name /^button_\d+$/
  const nativeBtn = snap.nodes.find(
    (n) => n.role === 'button' && /^button_\d+$/.test(n.name),
  );
  assert.ok(nativeBtn, 'native nameless button must keep button_<n> name');
  assert.equal(
    snapshotIsPinnedIconButton(snap, nativeBtn.frameId, nativeBtn.nodeId),
    false,
  );

  const pinnedIcons = snap.nodes.filter((n) =>
    snapshotIsPinnedIconButton(snap, n.frameId, n.nodeId),
  );
  assert.equal(
    pinnedIcons.length,
    40,
    'synthetic icon buttons must obey hard cap MAX_CLICKABLE_ICON_NODES = 40',
  );
  const searchIcons = pinnedIcons.filter((n) => n.name === '搜索');
  assert.equal(
    searchIcons.length,
    1,
    'input affix search icon must survive priority admission ahead of 55 general icons',
  );
  const inputNode = snap.nodes.find((n) => n.name === '关键字');
  assert.ok(inputNode);
  assert.equal(searchIcons[0].relatedNodeId, inputNode.nodeId);
});

test('P39a: two-phase relatedNodeId binds dual-input FcSearchPower, AntD clear, prefix icon, and honors disabled input', async () => {
  const page = createMinimalSnapshotDouble((h, body) => {
    // 1. 114 FcSearchPower: prepended .el-cascader (readonly input) + keyword input + suffix search + clear
    body.append(
      h(
        'div',
        { classes: 'el-input el-input-group fc-search-power' },
        h(
          'div',
          { classes: 'el-input-group__prepend' },
          h(
            'div',
            { classes: 'el-cascader' },
            h(
              'div',
              { classes: 'el-input' },
              h(
                'div',
                { classes: 'el-input__wrapper' },
                h('input', {
                  classes: 'el-input__inner',
                  type: 'text',
                  readOnly: true,
                  attrs: { 'aria-label': '筛选维度', placeholder: '请选择' },
                }),
              ),
            ),
          ),
        ),
        h(
          'div',
          { classes: 'el-input__wrapper' },
          h('input', {
            classes: 'el-input__inner',
            type: 'text',
            attrs: { 'aria-label': '操作日志关键字', placeholder: '请输入' },
          }),
          h(
            'span',
            { classes: 'el-input__suffix' },
            h(
              'span',
              { classes: 'el-input__suffix-inner' },
              h('i', { classes: 'el-input__clear el-icon-circle-close' }),
              h(
                'div',
                { classes: 'suffix-box', style: { cursor: 'pointer' } },
                h('i', { classes: 'el-icon-search', text: '🔍' }),
              ),
            ),
          ),
        ),
      ),
    );

    // 2. Prefix search icon placed BEFORE <input> in DOM order
    body.append(
      h(
        'div',
        { classes: 'el-input__wrapper' },
        h(
          'span',
          { classes: 'el-input__prefix' },
          h(
            'div',
            { classes: 'prefix-box', style: { cursor: 'pointer' } },
            h('i', { classes: 'fc-icon-search' }),
          ),
        ),
        h('input', {
          classes: 'el-input__inner',
          type: 'text',
          attrs: { 'aria-label': '前置搜索框' },
        }),
      ),
    );

    // 3. AntD input with role="img" inside .ant-input-clear-icon (deduped to 1 button)
    body.append(
      h(
        'span',
        { classes: 'ant-input-affix-wrapper' },
        h('input', {
          classes: 'ant-input',
          type: 'text',
          attrs: { 'aria-label': 'AntD搜索框' },
        }),
        h(
          'span',
          { classes: 'ant-input-suffix' },
          h(
            'span',
            { classes: 'ant-input-clear-icon' },
            h(
              'span',
              {
                classes: 'anticon anticon-close-circle',
                attrs: { role: 'img', 'aria-label': 'close-circle' },
              },
              h('svg', { attrs: { 'data-icon': 'close-circle' } }),
            ),
          ),
        ),
      ),
    );

    // 4. Disabled owning input -> icon button enabled: false
    body.append(
      h(
        'div',
        { classes: 'el-input__wrapper' },
        h('input', {
          classes: 'el-input__inner',
          type: 'text',
          disabled: true,
          attrs: { 'aria-label': '禁用输入框' },
        }),
        h(
          'span',
          { classes: 'el-input__suffix' },
          h(
            'div',
            { classes: 'suffix-box', style: { cursor: 'pointer' } },
            h('i', { classes: 'el-icon-search' }),
          ),
        ),
      ),
    );
  });

  const snap = await captureBrowserSnapshot(page, { pageId: randomUUID() });
  assert.equal(validateContract('BrowserSnapshot', snap).success, true);

  const auditInput = snap.nodes.find((n) => n.name === '操作日志关键字');
  const prefixInput = snap.nodes.find((n) => n.name === '前置搜索框');
  const antdInput = snap.nodes.find((n) => n.name === 'AntD搜索框');
  const disabledInput = snap.nodes.find((n) => n.name === '禁用输入框');
  assert.ok(auditInput && prefixInput && antdInput && disabledInput);

  // FcSearchPower: both '清除' and '搜索' bind to keyword input (NOT combobox)
  const auditClear = snap.nodes.find(
    (n) =>
      n.role === 'button' &&
      n.name === '清除' &&
      n.relatedNodeId === auditInput.nodeId,
  );
  const auditSearch = snap.nodes.find(
    (n) =>
      n.role === 'button' &&
      n.name === '搜索' &&
      n.relatedNodeId === auditInput.nodeId,
  );
  assert.ok(auditClear, 'FcSearchPower clear icon binds to keyword input');
  assert.ok(auditSearch, 'FcSearchPower search icon binds to keyword input');
  assert.equal(auditSearch.text, '', 'icon glyph 🔍 must not pollute text');
  assert.equal(
    snap.nodes.some((n) => n.text === '🔍'),
    false,
    'icon glyph inside promoted icon surface must not emit duplicate statictext',
  );

  // Prefix icon before input still gets relatedNodeId via phase-2 post-processing
  const prefixSearch = snap.nodes.find(
    (n) =>
      n.role === 'button' &&
      n.name === '搜索' &&
      n.relatedNodeId === prefixInput.nodeId,
  );
  assert.ok(prefixSearch, 'prefix search icon binds to following input');

  // AntD clear icon emits 1 button and suppresses duplicate inner role="img"
  const antdClears = snap.nodes.filter(
    (n) => n.relatedNodeId === antdInput.nodeId,
  );
  assert.equal(antdClears.length, 1);
  assert.equal(antdClears[0].role, 'button');
  assert.equal(antdClears[0].name, '清除');
  assert.equal(
    snap.nodes.some((n) => n.role === 'img' && n.name === 'close-circle'),
    false,
  );

  // Disabled owning input yields enabled: false on its suffix icon
  const disabledSearch = snap.nodes.find(
    (n) =>
      n.role === 'button' &&
      n.name === '搜索' &&
      n.relatedNodeId === disabledInput.nodeId,
  );
  assert.ok(disabledSearch);
  assert.equal(disabledSearch.enabled, false);
});

test('P39a: PolicyInterceptor treats 搜索/清除/刷新/筛选/关闭 as read-only across modes while keeping write/delete/submit protection strict', () => {
  const modes = [
    new PolicyInterceptor({ mode: 'non_submitting' }),
    new PolicyInterceptor({
      mode: 'approved_workflows',
      allowedOrigins: ['https://app.test'],
      writeScope: ['https://app.test/org'],
    }),
    new PolicyInterceptor({ mode: 'exploration' }),
  ];

  const readOnlyNames = ['搜索', '清除', '刷新', '筛选', '关闭'];
  for (const policy of modes) {
    for (const name of readOnlyNames) {
      const res = policy.checkAction(
        {
          name: 'click',
          args: {
            target: {
              snapshotId: 'snap-1',
              pageId: 'page-1',
              nodeId: 'main_node_1',
              frameId: 'main',
            },
          },
        },
        {
          nodeId: 'main_node_1',
          role: 'button',
          tag: 'button',
          name,
          text: '',
        },
        'https://app.test/list',
      );
      assert.equal(
        res.allowed,
        true,
        `expected '${name}' button to be allowed as read-only`,
      );
    }
  }

  // Real write / destructive / submit buttons remain strictly denied outside write scope
  const strictPolicies = [
    new PolicyInterceptor({ mode: 'non_submitting' }),
    new PolicyInterceptor({
      mode: 'approved_workflows',
      allowedOrigins: ['https://app.test'],
      writeScope: ['https://app.test/org'],
    }),
  ];
  const deniedTargets = [
    {
      nodeId: 'submit-1',
      role: 'button',
      tag: 'button',
      name: '查询',
      text: '查询',
      isDangerousMutation: true,
    },
    {
      nodeId: 'del-1',
      role: 'button',
      tag: 'button',
      name: '删除',
      text: '删除',
    },
    {
      nodeId: 'save-1',
      role: 'button',
      tag: 'button',
      name: '保存',
      text: '保存',
    },
    {
      nodeId: 'new-1',
      role: 'button',
      tag: 'button',
      name: '新建',
      text: '新建',
    },
    {
      nodeId: 'add-1',
      role: 'button',
      tag: 'button',
      name: '新增',
      text: '新增',
    },
    {
      nodeId: 'sub-1',
      role: 'button',
      tag: 'button',
      name: '提交',
      text: '提交',
    },
    {
      nodeId: 'rm-1',
      role: 'button',
      tag: 'button',
      name: 'Delete',
      text: 'Delete',
    },
  ];
  for (const policy of strictPolicies) {
    for (const meta of deniedTargets) {
      const res = policy.checkAction(
        {
          name: 'click',
          args: {
            target: {
              snapshotId: 'snap-1',
              pageId: 'page-1',
              nodeId: meta.nodeId,
              frameId: 'main',
            },
          },
        },
        meta,
        'https://app.test/list',
      );
      assert.equal(
        res.allowed,
        false,
        `expected '${meta.name}' (dangerous=${Boolean(meta.isDangerousMutation)}) to be denied`,
      );
      assert.equal(res.reasonCode, STABLE_REASON_CODES.POLICY_DENIED);
    }
  }
});

test('P39a: extractColumnSortState populates SnapshotNode.value across Element/AntD/ARIA/Vxe headers without altering role/name/text or input values', async () => {
  const page = createMinimalSnapshotDouble((h, body) => {
    body.append(
      h(
        'table',
        {},
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            // Element Plus: descending
            h(
              'th',
              { classes: 'is-sortable descending el-table__cell' },
              h(
                'div',
                { classes: 'cell', text: '更新时间' },
                h(
                  'span',
                  { classes: 'caret-wrapper' },
                  h('i', { classes: 'sort-caret ascending' }),
                  h('i', { classes: 'sort-caret descending' }),
                ),
              ),
            ),
            // Element Plus: default (sortable, neither active)
            h(
              'th',
              { classes: 'is-sortable el-table__cell' },
              h(
                'div',
                { classes: 'cell', text: '创建时间' },
                h(
                  'span',
                  { classes: 'caret-wrapper' },
                  h('i', { classes: 'sort-caret ascending' }),
                  h('i', { classes: 'sort-caret descending' }),
                ),
              ),
            ),
            // Element Plus: non-sortable
            h(
              'th',
              { classes: 'is-leaf el-table__cell' },
              h('div', { classes: 'cell', text: '备注' }),
            ),
            // AntD: ascending inside .ant-table-column-sorters (plural) + arrow decoration (singular)
            h(
              'th',
              { classes: 'ant-table-cell ant-table-column-has-sorters' },
              h(
                'div',
                { classes: 'ant-table-column-sorters' },
                h('span', {
                  classes: 'ant-table-column-title',
                  text: '告警数',
                }),
                h(
                  'span',
                  { classes: 'ant-table-column-sorter' },
                  h('span', {
                    classes: 'ant-table-column-sorter-up active',
                    text: '▲',
                  }),
                  h('span', {
                    classes: 'ant-table-column-sorter-down',
                    text: '▼',
                  }),
                ),
              ),
            ),
            // ARIA columnheader with sort button
            h(
              'th',
              { attrs: { 'aria-sort': 'ascending' } },
              h('button', { type: 'button', text: '响应耗时' }),
            ),
            // Vxe sortable descending
            h(
              'th',
              { classes: 'vxe-header--column is--sortable' },
              h(
                'div',
                { classes: 'vxe-cell' },
                h('span', { classes: 'vxe-cell--title', text: '风险分' }),
                h(
                  'span',
                  { classes: 'vxe-cell--sort' },
                  h('i', { classes: 'vxe-sort--asc-btn' }),
                  h('i', { classes: 'vxe-sort--desc-btn sort--active' }),
                ),
              ),
            ),
            // Sortable header with embedded input/checkbox/select must NOT overwrite control values
            h(
              'th',
              { classes: 'is-sortable ascending' },
              h('input', {
                type: 'text',
                value: 'alice',
                attrs: { 'aria-label': '列筛选' },
              }),
              h('input', {
                type: 'checkbox',
                attrs: { 'aria-label': '全选' },
              }),
              h(
                'select',
                { attrs: { 'aria-label': '状态过滤' } },
                h('option', { text: '全部' }),
              ),
              h('div', { classes: 'cell', text: '负责人' }),
            ),
            // PRIVATE_CONTROL header must not leak sort state
            h(
              'th',
              {
                classes: 'is-sortable descending',
                attrs: { 'data-sensitive': 'true' },
              },
              h('div', { classes: 'cell', text: '密钥列' }),
            ),
          ),
        ),
      ),
    );
  });

  const snap = await captureBrowserSnapshot(page, { pageId: randomUUID() });
  assert.equal(validateContract('BrowserSnapshot', snap).success, true);

  const byText = (t) => snap.nodes.find((n) => n.text === t);
  const updated = byText('更新时间');
  assert.ok(updated);
  assert.equal(updated.role, 'statictext');
  assert.equal(updated.name, '更新时间');
  assert.equal(updated.value, '排序：降序');

  const created = byText('创建时间');
  assert.ok(created);
  assert.equal(created.role, 'statictext');
  assert.equal(created.value, '排序：默认');

  const remark = byText('备注');
  assert.ok(remark);
  assert.equal(remark.value, undefined);

  const alertCount = byText('告警数');
  assert.ok(alertCount);
  assert.equal(alertCount.value, '排序：升序');
  // Sorter arrows themselves must not receive sort state value
  assert.equal(byText('▲')?.value, undefined);
  assert.equal(byText('▼')?.value, undefined);

  const latencyBtn = snap.nodes.find(
    (n) => n.role === 'button' && n.text === '响应耗时',
  );
  assert.ok(latencyBtn);
  assert.equal(latencyBtn.value, '排序：升序');

  const riskScore = byText('风险分');
  assert.ok(riskScore);
  assert.equal(riskScore.value, '排序：降序');

  // Embedded form controls inside sortable <th> keep their own value
  const colInput = snap.nodes.find((n) => n.name === '列筛选');
  assert.equal(colInput?.value, 'alice');
  const colCheckbox = snap.nodes.find((n) => n.name === '全选');
  assert.equal(colCheckbox?.value, undefined);
  const colSelect = snap.nodes.find((n) => n.name === '状态过滤');
  assert.equal(colSelect?.value, '全部');
  assert.equal(byText('负责人')?.value, '排序：升序');

  // PRIVATE_CONTROL header does not emit sort state
  assert.equal(byText('密钥列')?.value, undefined);
});

test('P39a: resolveTarget locates pinned pure-icon div.suffix-box via frame.locator(tag).nth(index), rejects non-native .is-disabled / aria-disabled, and refuses remounted nodes', async () => {
  function makeLocator(elements) {
    const loc = {
      count: async () => elements.length,
      isVisible: async () => elements.length > 0,
      isEnabled: async () => true,
      elementHandle: async () => elements[0] ?? null,
      evaluateAll: async (fn, target) => fn(elements, target),
      nth: (index) => ({
        __nth: index,
        count: async () => (elements[index] ? 1 : 0),
        isVisible: async () => Boolean(elements[index]),
        isEnabled: async () => true,
        elementHandle: async () => elements[index] ?? null,
        evaluateAll: async (fn, target) =>
          fn(elements[index] ? [elements[index]] : [], target),
      }),
    };
    return loc;
  }

  function buildResolverHarness({
    divClasses = 'suffix-box',
    divAriaDisabled = null,
    connected = true,
    frameChanged = false,
    targetUntouched = true,
    extraRoleButton = null,
  } = {}) {
    const decoyDiv = {
      tagName: 'DIV',
      isConnected: true,
      classList: ['wrapper'],
      getAttribute: () => null,
      closest: () => null,
    };
    const pinnedDiv = {
      tagName: 'DIV',
      isConnected: connected,
      classList: divClasses.split(/\s+/).filter(Boolean),
      getAttribute: (k) => (k === 'aria-disabled' ? divAriaDisabled : null),
      closest: (sel) => {
        if (
          sel.includes('.is-disabled') &&
          pinnedDiv.classList.includes('is-disabled')
        ) {
          return pinnedDiv;
        }
        if (
          sel.includes('[aria-disabled="true"]') &&
          divAriaDisabled === 'true'
        ) {
          return pinnedDiv;
        }
        return null;
      },
      isVisible: async () => true,
      isEnabled: async () => true, // Playwright returns true for plain <div>
      dispose: async () => {},
      evaluate: async (fn, arg) => fn(pinnedDiv, arg),
      asElement: () => pinnedDiv,
    };
    const node = {
      nodeId: 'main_node_7',
      frameId: 'main',
      role: 'button',
      name: '搜索',
      text: '',
      visible: true,
      enabled: true,
      bounds: { left: 10, top: 10, width: 24, height: 24 },
      isSensitive: false,
    };
    const witness = {
      changed: () => frameChanged,
      targetUnchanged: () => targetUntouched,
      enterButton: () => null,
      stop: () => {},
    };
    const byNodeId = new Map([['main_node_7', pinnedDiv]]);
    const divCalls = [];
    const page = {
      url: () => 'https://fixture.test/p39a',
      title: async () => 'Resolver Test',
      viewportSize: () => ({ width: 1280, height: 720 }),
      name: () => '',
      parentFrame: () => null,
      mainFrame: () => page,
      frames: () => [page],
      evaluateHandle: async () => ({
        evaluate: async (fn, arg) =>
          fn(
            Object.assign(
              {
                results: [node],
                truncated: false,
                pinnedIconNodeIds: ['main_node_7'],
                byNodeId,
              },
              witness,
            ),
            arg,
          ),
        evaluateHandle: async (fn, arg) => {
          const val = fn({ byNodeId }, arg);
          return {
            asElement: () => (val ? val : null),
            dispose: async () => {},
          };
        },
        dispose: async () => {},
      }),
      getByRole: () => makeLocator(extraRoleButton ? [extraRoleButton] : []),
      getByText: () => makeLocator([]),
      locator: (selector) => {
        divCalls.push(selector);
        if (selector === 'div') return makeLocator([decoyDiv, pinnedDiv]);
        return makeLocator([]);
      },
    };
    return { page, divCalls, pinnedDiv };
  }

  // 1. Happy path: resolves pinned div.suffix-box via frame.locator('div').nth(1)
  const ok = buildResolverHarness();
  const snapOk = await captureBrowserSnapshot(ok.page, {
    pageId: randomUUID(),
  });
  assert.equal(snapshotIsPinnedIconButton(snapOk, 'main', 'main_node_7'), true);
  const resOk = await resolveTarget(
    ok.page,
    {
      snapshotId: snapOk.snapshotId,
      pageId: snapOk.pageId,
      nodeId: 'main_node_7',
      frameId: 'main',
    },
    snapOk,
  );
  assert.equal(resOk.status, 'resolved');
  assert.equal(resOk.locator.__nth, 1);
  assert.ok(ok.divCalls.includes('div'));

  // 2. Non-native `.is-disabled` rejects with TARGET_DISABLED
  const disabledClass = buildResolverHarness({
    divClasses: 'suffix-box is-disabled',
  });
  const snapDisabledClass = await captureBrowserSnapshot(disabledClass.page, {
    pageId: randomUUID(),
  });
  const resDisabledClass = await resolveTarget(
    disabledClass.page,
    {
      snapshotId: snapDisabledClass.snapshotId,
      pageId: snapDisabledClass.pageId,
      nodeId: 'main_node_7',
      frameId: 'main',
    },
    snapDisabledClass,
  );
  assert.equal(resDisabledClass.status, 'rejected');
  assert.equal(
    resDisabledClass.reasonCode,
    STABLE_REASON_CODES.TARGET_DISABLED,
  );

  // 3. Non-native `aria-disabled="true"` rejects with TARGET_DISABLED
  const disabledAria = buildResolverHarness({ divAriaDisabled: 'true' });
  const snapDisabledAria = await captureBrowserSnapshot(disabledAria.page, {
    pageId: randomUUID(),
  });
  const resDisabledAria = await resolveTarget(
    disabledAria.page,
    {
      snapshotId: snapDisabledAria.snapshotId,
      pageId: snapDisabledAria.pageId,
      nodeId: 'main_node_7',
      frameId: 'main',
    },
    snapDisabledAria,
  );
  assert.equal(resDisabledAria.status, 'rejected');
  assert.equal(resDisabledAria.reasonCode, STABLE_REASON_CODES.TARGET_DISABLED);

  // 4. Detached/remounted div.suffix-box NEVER falls back to tag locator in bindUniqueTarget
  const gone = buildResolverHarness({ connected: false, frameChanged: true });
  const snapGone = await captureBrowserSnapshot(gone.page, {
    pageId: randomUUID(),
  });
  const resGone = await resolveTarget(
    gone.page,
    {
      snapshotId: snapGone.snapshotId,
      pageId: snapGone.pageId,
      nodeId: 'main_node_7',
      frameId: 'main',
    },
    snapGone,
  );
  assert.equal(resGone.status, 'rejected');
  assert.equal(resGone.reasonCode, STABLE_REASON_CODES.TARGET_NOT_FOUND);

  // 5. Detached div.suffix-box when an unrelated <button>搜索</button> exists rejects VERSION_CONFLICT
  const lookalikeBtn = {
    tagName: 'BUTTON',
    isConnected: true,
    dispose: async () => {},
    evaluate: async (fn, arg) => fn(lookalikeBtn, arg),
  };
  const remountWithLookalike = buildResolverHarness({
    connected: false,
    frameChanged: true,
    extraRoleButton: lookalikeBtn,
  });
  const snapRemount = await captureBrowserSnapshot(remountWithLookalike.page, {
    pageId: randomUUID(),
  });
  const resRemount = await resolveTarget(
    remountWithLookalike.page,
    {
      snapshotId: snapRemount.snapshotId,
      pageId: snapRemount.pageId,
      nodeId: 'main_node_7',
      frameId: 'main',
    },
    snapRemount,
  );
  assert.equal(resRemount.status, 'rejected');
  assert.equal(resRemount.reasonCode, STABLE_REASON_CODES.VERSION_CONFLICT);

  // 6. Mutated pinned div.suffix-box rejects VERSION_CONFLICT
  const mutated = buildResolverHarness({
    frameChanged: true,
    targetUntouched: false,
  });
  const snapMutated = await captureBrowserSnapshot(mutated.page, {
    pageId: randomUUID(),
  });
  const resMutated = await resolveTarget(
    mutated.page,
    {
      snapshotId: snapMutated.snapshotId,
      pageId: snapMutated.pageId,
      nodeId: 'main_node_7',
      frameId: 'main',
    },
    snapMutated,
  );
  assert.equal(resMutated.status, 'rejected');
  assert.equal(resMutated.reasonCode, STABLE_REASON_CODES.VERSION_CONFLICT);
});
