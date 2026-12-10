import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createCustomSelectProbe,
  selectCustomOption,
} from '../dist/custom-select.js';
import { PolicyInterceptor } from '../dist/policy.js';

// Small light-DOM double for the probe's selectors and styles. The Chromium
// fixture covers layout, Playwright hit testing and actual event dispatch.
function matches(el, selector) {
  return selector.split(',').some((part) => {
    let rule = part.trim();
    const negation = rule.match(/:not\(([^)]+)\)/);
    if (negation) {
      if (matches(el, negation[1])) return false;
      rule = rule.replace(negation[0], '');
    }
    if (rule === ':disabled') return 'disabled' in el.attrs;
    for (const [token, key, op, value] of rule.matchAll(
      /\[(\S+?)(?:(~=|=)"([^"]*)")?\]/g,
    )) {
      const actual = el.getAttribute(key);
      if (
        actual === null ||
        (op === '=' && actual !== value) ||
        (op === '~=' && !actual.split(/\s+/).includes(value))
      )
        return false;
      rule = rule.replace(token, '');
    }
    const tag = rule.match(/^[\w-]+/);
    if (tag && tag[0] !== el.localName) return false;
    for (const [, key] of rule.matchAll(/\.([\w-]+)/g))
      if (!el.classes.has(key)) return false;
    const id = rule.match(/#([\w-]+)/);
    return !id || el.attrs.id === id[1];
  });
}
class Element {
  constructor(doc, localName, props, children) {
    this.ownerDocument = doc;
    this.localName = localName;
    this.attrs = props.attrs ?? {};
    this.classes = new Set((props.classes ?? '').split(' ').filter(Boolean));
    this.style = props.style ?? {};
    this.label = props.label ?? '';
    this.value = props.value ?? '';
    this.onClick = props.onClick;
    this.onMouseDown = props.onMouseDown;
    this.onScroll = props.onScroll;
    if (props.scrollHeight !== undefined)
      this.scrollHeight = props.scrollHeight;
    if (props.clientHeight !== undefined)
      this.clientHeight = props.clientHeight;
    if (props.scrollTop !== undefined) this.scrollTop = props.scrollTop;
    this.children = [];
    this.parentElement = null;
    for (const child of children) this.append(child);
  }
  dispatchEvent(event) {
    if (event?.type === 'scroll') this.onScroll?.(event);
    return true;
  }
  get type() {
    return this.attrs.type ?? (this.localName === 'button' ? 'submit' : 'text');
  }
  get isConnected() {
    return this.getRootNode() === this.ownerDocument;
  }
  get innerText() {
    return [
      this.label,
      ...this.children
        .filter((c) => !c.closest('[hidden]'))
        .map((c) => c.innerText),
    ]
      .join(' ')
      .trim();
  }
  getRootNode() {
    return this.parentElement
      ? this.parentElement.getRootNode()
      : (this.root ?? this);
  }
  getAttribute(name) {
    return this.attrs[name] ?? null;
  }
  getBoundingClientRect() {
    const size = this.closest('[hidden]') ? 0 : (this.style.size ?? 100);
    return { width: size, height: size };
  }
  append(child) {
    child.parentElement = this;
    this.children.push(child);
  }
  remove() {
    this.parentElement.children = this.parentElement.children.filter(
      (el) => el !== this,
    );
    this.parentElement = null;
  }
  matches(selector) {
    return matches(this, selector);
  }
  closest(selector) {
    return this.matches(selector)
      ? this
      : (this.parentElement?.closest(selector) ?? null);
  }
  contains(el) {
    return el === this || this.children.some((child) => child.contains(el));
  }
  querySelectorAll(selector) {
    return this.children.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function dom() {
  const listeners = new Map();
  function fire(type, element) {
    let blocked = false;
    const path = [];
    for (let node = element; node; node = node.parentElement) path.push(node);
    for (const handler of listeners.get(type) ?? []) {
      handler({
        type,
        isTrusted: true,
        composedPath: () => path,
        preventDefault: () => {
          blocked = true;
        },
        stopImmediatePropagation() {},
      });
      if (blocked) break;
    }
    return !blocked;
  }
  const doc = {
    URL: 'https://fixture.test/page',
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    defaultView: {
      Element,
      addEventListener(type, handler) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(handler);
      },
      removeEventListener(type, handler) {
        listeners.get(type).delete(handler);
      },
      CSS: { escape: (id) => id },
      getComputedStyle: (el) => ({
        visibility: 'visible',
        opacity: '1',
        ...el.style,
      }),
    },
  };
  const el = (tag, props = {}, ...children) =>
    new Element(doc, tag, props, children);
  const body = el('body');
  body.root = doc;
  const clicks = [];
  const grants = [];
  const presses = [];
  let childHandles = 0;
  class Handle {
    constructor(value) {
      this.value = value;
      childHandles++;
    }
    async evaluate(fn, args) {
      const data =
        args && typeof args === 'object'
          ? Object.fromEntries(
              Object.entries(args).map(([key, item]) => [
                key,
                item instanceof Handle ? item.value : item,
              ]),
            )
          : args;
      return fn(this.value, data);
    }
    async evaluateHandle(fn, args) {
      return new Handle(await this.evaluate(fn, args));
    }
    asElement() {
      return this.value instanceof Element ? this : null;
    }
    async press(key) {
      presses.push([this.value, key]);
      this.value.onKey?.(key);
    }
    async click({ timeout }) {
      assert.ok(timeout > 0 && timeout <= 2000);
      const target = this.value.beforeDispatch?.() ?? this.value;
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
        if (fire(type, target) && type === 'mousedown') {
          target.onMouseDown?.();
        }
      }
      if (fire('click', target)) {
        clicks.push(target);
        target.onClick?.();
      }
    }
    async dispose() {
      childHandles--;
    }
  }
  async function select(trigger, label, overrides) {
    const handle = new Handle(trigger);
    try {
      return await selectCustomOption(handle, label, {
        async authorizeClick(candidate, live) {
          grants.push(candidate.value);
          const intercept = new PolicyInterceptor({ mode: 'non_submitting' });
          const check = intercept.checkAction(
            { name: 'click', args: {} },
            live,
            'https://fixture.test/',
          );
          return check.allowed ? null : check.reasonCode;
        },
        async settleAfterClick() {
          return { stable: true };
        },
        async captureSelection() {},
        ...overrides,
      });
    } finally {
      await handle.dispose();
      assert.equal(childHandles, 0, 'all nested handles are released');
      assert.ok(
        [...listeners.values()].every((set) => set.size === 0),
        'guard always detaches',
      );
    }
  }
  return { el, body, doc, select, clicks, grants, fire, presses };
}

const option = (el, label, props = {}, ...children) =>
  el(
    'li',
    {
      ...props,
      classes: `el-select-dropdown__item ${props.classes ?? ''}`,
      label,
    },
    ...children,
  );
function elementFixture() {
  const page = dom();
  const { el, body } = page;
  const trigger = el('input', {
    classes: 'el-input__inner',
    attrs: { readonly: '' },
    value: '默认',
  });
  const hitArea = el('div', { classes: 'el-input' }, trigger);
  const dropdown = el('div', { classes: 'el-select' }, hitArea);
  const popup = el('div', {
    classes: 'el-select-dropdown',
    attrs: { hidden: '' },
  });
  body.append(dropdown);
  dropdown.append(popup);
  trigger.onClick = () => {
    hitArea.classes.add('is-focus');
    popup.remove();
    body.append(popup);
    delete popup.attrs.hidden;
  };
  return { ...page, trigger, hitArea, dropdown, popup };
}
const noWait = (t) => {
  let time = 0;
  t.mock.method(Date, 'now', () => (time += 400));
};

test('Element portal only uses the newly opened popup, treats the label literally, and verifies a real value change', async () => {
  const { el, body, trigger, popup, select, clicks, grants } = elementFixture();
  const label = '访问 [a.*] 记录';
  const found = option(el, '访问  [a.*]\n记录', {
    onClick: () => {
      trigger.value = label;
    },
  });
  popup.append(option(el, `${label}详情`));
  popup.append(el('div', { style: { opacity: '0' } }, option(el, label)));
  popup.append(found);
  body.append(el('div', { classes: 'el-select-dropdown' }, option(el, label)));
  const dispatched = [];
  assert.deepEqual(
    await select(trigger, label, {
      onWriteDispatch() {
        // Authorize the exact surface before advancing the write phase, but
        // advance it before Playwright gets a chance to send the click.
        assert.equal(clicks.length, dispatched.length);
        dispatched.push(grants.at(-1));
      },
    }),
    { status: 'succeeded' },
  );
  assert.deepEqual(dispatched, [trigger, found]);
  assert.deepEqual(clicks, [trigger, found]);
  assert.deepEqual(grants, [trigger, found]);
});

test('a destructive word in plain option text is not a submit button', async () => {
  const { el, trigger, popup, select, clicks } = elementFixture();
  const item = option(el, '删除', {
    onClick: () => {
      trigger.value = '删除';
    },
  });
  popup.append(item);
  assert.deepEqual(await select(trigger, '删除'), { status: 'succeeded' });
  assert.deepEqual(clicks, [trigger, item]);
});

test('Ant ownership can use a zero-size ARIA mirror without selecting it; verify the rendered label, not the hidden input', async () => {
  const { el, body, select, clicks } = dom();
  const display = el('span', {
    classes: 'ant-select-selection-item',
    label: '默认',
    style: { pointerEvents: 'none' },
  });
  const search = el('input', {
    attrs: { role: 'combobox', 'aria-controls': 'ant-list' },
    value: 'unrelated',
    style: { opacity: '0' },
  });
  const trigger = el(
    'div',
    { classes: 'ant-select-selector' },
    search,
    display,
  );
  const found = el(
    'div',
    {
      classes: 'ant-select-item ant-select-item-option',
      onClick: () => {
        display.label = '启用';
      },
    },
    el('div', { classes: 'ant-select-item-option-content', label: '启用' }),
  );
  const popup = el(
    'div',
    { classes: 'ant-select-dropdown', attrs: { hidden: '' } },
    el(
      'div',
      { attrs: { id: 'ant-list', role: 'listbox' }, style: { size: 0 } },
      el('div', { attrs: { role: 'option' }, label: '启用' }),
    ),
    found,
  );
  const other = el(
    'div',
    { classes: 'ant-select-dropdown', attrs: { hidden: '' } },
    el('div', { classes: 'ant-select-item-option', label: '启用' }),
  );
  trigger.onClick = () => {
    delete popup.attrs.hidden;
    delete other.attrs.hidden;
  };
  body.append(el('div', { classes: 'ant-select' }, trigger));
  body.append(popup);
  body.append(other);
  assert.deepEqual(await select(trigger, '启用'), { status: 'succeeded' });
  assert.deepEqual(clicks, [trigger, found]);
  assert.equal(search.value, 'unrelated');
});

test('a proven already-open ARIA listbox skips the opener', async () => {
  const { el, body, select, clicks } = dom();
  const trigger = el('button', {
    attrs: { role: 'combobox', type: 'button', 'aria-controls': 'items' },
    label: '原值',
  });
  const item = el('li', {
    attrs: { role: 'option' },
    label: '新值',
    onClick: () => {
      trigger.label = '新值';
    },
  });
  body.append(trigger);
  body.append(el('ul', { attrs: { role: 'listbox', id: 'items' } }, item));
  assert.deepEqual(await select(trigger, '新值'), { status: 'succeeded' });
  assert.deepEqual(clicks, [item]);
});

for (const [name, rows, code] of [
  ['prefix only', (el) => [option(el, '默认设置')], 'OPTION_NOT_FOUND'],
  [
    'duplicate exact labels',
    (el) => [
      option(el, '默认'),
      option(el, '默认', { classes: 'is-disabled' }),
    ],
    'OPTION_AMBIGUOUS',
  ],
  [
    'disabled exact label',
    (el) => [option(el, '默认', { classes: 'is-disabled' })],
    'TARGET_DISABLED',
  ],
  [
    'button disguised as option',
    (el) => [
      el('button', { classes: 'el-select-dropdown__item', label: '默认' }),
    ],
    'POLICY_DENIED',
  ],
  [
    'nested submit button',
    (el) => [option(el, '', {}, el('button', { label: '默认' }))],
    'POLICY_DENIED',
  ],
  [
    'nested link',
    (el) => [
      option(el, '', {}, el('a', { attrs: { href: '/other' }, label: '默认' })),
    ],
    'POLICY_DENIED',
  ],
]) {
  test(`${name} never dispatches an option click`, async (t) => {
    noWait(t);
    const { el, trigger, popup, select, clicks } = elementFixture();
    rows(el).forEach((row) => popup.append(row));
    let dispatches = 0;
    const result = await select(trigger, '默认', {
      onWriteDispatch: () => dispatches++,
    });
    assert.equal(result.reasonCode, code);
    assert.match(result.reason, /[\u4e00-\u9fff]/);
    assert.deepEqual(clicks, [trigger]);
    assert.equal(dispatches, 1, 'only the opener crossed the write boundary');
  });
}

test('ambiguous owned popups and unrelated body layers are never guessed', async (t) => {
  noWait(t);
  for (const owned of [true, false]) {
    const { el, body, trigger, hitArea, dropdown, popup, select, clicks } =
      elementFixture();
    popup.append(option(el, '默认'));
    const second = el(
      'div',
      { classes: 'el-select-dropdown', attrs: { hidden: '' } },
      option(el, '默认'),
    );
    (owned ? dropdown : body).append(second);
    trigger.onClick = () => {
      hitArea.classes.add('is-focus');
      delete second.attrs.hidden;
      if (owned) delete popup.attrs.hidden;
    };
    assert.equal(
      (await select(trigger, '默认')).reasonCode,
      owned ? 'OPTION_AMBIGUOUS' : 'OPTION_NOT_FOUND',
    );
    assert.deepEqual(clicks, [trigger]);
  }
});

test('a newly visible unrelated portal cannot win while the owned popup is still loading', async () => {
  const { el, body, trigger, popup, select, clicks } = elementFixture();
  const openOwned = trigger.onClick;
  const decoy = el(
    'div',
    { classes: 'el-select-dropdown', attrs: { hidden: '' } },
    option(el, '启用'),
  );
  body.append(decoy);
  trigger.onClick = () => {
    delete decoy.attrs.hidden;
    setTimeout(openOwned, 110);
  };
  const item = option(el, '启用', {
    onClick: () => {
      trigger.value = '启用';
    },
  });
  popup.append(item);
  assert.deepEqual(await select(trigger, '启用'), { status: 'succeeded' });
  assert.deepEqual(clicks, [trigger, item]);
});

test('a Vue 2 popper ref binds an already-portalled Element UI dropdown', async () => {
  const { el, body, trigger, dropdown, popup, select, clicks } =
    elementFixture();
  popup.remove();
  body.append(popup);
  delete popup.attrs.hidden;
  dropdown.__vue__ = {
    $el: dropdown,
    $options: { name: 'ElSelect' },
    $refs: { popper: { $el: popup } },
  };
  const item = option(el, '启用', {
    onClick: () => {
      trigger.value = '启用';
    },
  });
  popup.append(item);
  assert.deepEqual(await select(trigger, '启用'), { status: 'succeeded' });
  assert.deepEqual(
    clicks,
    [item],
    'the proven, already-open popup is not toggled',
  );
});

test('a default submit opener and unsupported ordinary inputs do not click', async () => {
  const { el, body, select, clicks } = dom();
  const submit = el('button', {
    attrs: { role: 'combobox', 'aria-controls': 'options' },
    label: '筛选',
  });
  const input = el('input');
  body.append(el('form', {}, submit, input));
  body.append(
    el('ul', { attrs: { id: 'options', role: 'listbox', hidden: '' } }),
  );
  assert.equal((await select(submit, '启用')).reasonCode, 'POLICY_DENIED');
  assert.equal(
    (await select(input, '启用')).reasonCode,
    'SELECT_TARGET_UNSUPPORTED',
  );
  assert.deepEqual(clicks, []);
});

test('Element Plus .el-select__wrapper supports single-select with aria-controls teleported dropdown and pagination sizes while rejecting multiselect/malformed layouts', async (t) => {
  // 1. Malformed wrapper without selection/placeholder slot is still rejected safely.
  {
    const { el, body, select, clicks } = dom();
    const trigger = el('input', {
      attrs: { role: 'combobox', 'aria-expanded': 'false' },
    });
    body.append(
      el(
        'div',
        { classes: 'el-select' },
        el('div', { classes: 'el-select__wrapper is-focused' }, trigger),
      ),
    );
    assert.equal(
      (await select(trigger, '启用')).reasonCode,
      'SELECT_TARGET_UNSUPPORTED',
    );
    assert.deepEqual(clicks, []);
  }

  // 2. Multi-select Element Plus (.is-multiple / .el-tag / .el-select__tags) is skipped.
  for (const multiClass of ['is-multiple', 'el-select--multiple']) {
    const { el, body, select, clicks } = dom();
    const combo = el('input', {
      classes: 'el-select__input',
      attrs: { role: 'combobox', 'aria-controls': 'ep-multi-list' },
    });
    const wrapper = el(
      'div',
      { classes: 'el-select__wrapper' },
      el(
        'div',
        { classes: 'el-select__selection' },
        el('div', { classes: 'el-select__selected-item el-tag', label: 'A' }),
        el(
          'div',
          { classes: 'el-select__selected-item el-select__input-wrapper' },
          combo,
        ),
      ),
    );
    body.append(el('div', { classes: `el-select ${multiClass}` }, wrapper));
    body.append(
      el(
        'div',
        { classes: 'el-popper el-select__popper' },
        el(
          'div',
          { classes: 'el-select-dropdown is-multiple' },
          el(
            'ul',
            { attrs: { id: 'ep-multi-list', role: 'listbox' } },
            option(el, '启用'),
          ),
        ),
      ),
    );
    assert.equal(
      (await select(wrapper, '启用')).reasonCode,
      'SELECT_TARGET_UNSUPPORTED',
    );
    assert.deepEqual(clicks, []);
  }

  // 3. Standard Element Plus single-select with .is-transparent placeholder ("请选择")
  // and teleported #el-id-* listbox inside .el-popper > .el-select-dropdown.
  {
    const { el, body, select, clicks } = dom();
    const combo = el('input', {
      classes: 'el-select__input',
      attrs: {
        role: 'combobox',
        'aria-controls': 'el-id-1024-list',
        'aria-expanded': 'false',
      },
      style: { opacity: '0' },
    });
    const placeholder = el('div', {
      classes: 'el-select__selected-item el-select__placeholder is-transparent',
      label: '请选择',
    });
    const wrapper = el(
      'div',
      { classes: 'el-select__wrapper' },
      el(
        'div',
        { classes: 'el-select__selection' },
        el(
          'div',
          {
            classes:
              'el-select__selected-item el-select__input-wrapper is-hidden',
          },
          combo,
        ),
        placeholder,
      ),
    );
    const owner = el('div', { classes: 'el-select' }, wrapper);
    const picked = option(el, '高危资产', {
      onClick: () => {
        placeholder.classes.delete('is-transparent');
        placeholder.label = '高危资产';
        combo.attrs['aria-expanded'] = 'false';
        popper.style.display = 'none';
        popper.attrs['aria-hidden'] = 'true';
      },
    });
    const disabledItem = option(el, '禁用分类', { classes: 'is-disabled' });
    const popper = el(
      'div',
      {
        classes: 'el-popper el-select__popper',
        attrs: { 'aria-hidden': 'true' },
        style: { display: 'none' },
      },
      el(
        'div',
        { classes: 'el-select-dropdown' },
        el(
          'ul',
          { attrs: { id: 'el-id-1024-list', role: 'listbox' } },
          picked,
          disabledItem,
        ),
      ),
    );
    // Unrelated visible dropdown in body must be ignored via aria-controls.
    const unrelated = el(
      'div',
      { classes: 'el-select-dropdown' },
      option(el, '高危资产'),
    );
    wrapper.onClick = () => {
      combo.attrs['aria-expanded'] = 'true';
      delete popper.style.display;
      popper.attrs['aria-hidden'] = 'false';
    };
    body.append(owner);
    body.append(unrelated);
    body.append(popper);

    // Selecting from inner combobox target clicks the visible wrapper and exact option.
    assert.deepEqual(await select(combo, '高危资产'), { status: 'succeeded' });
    assert.deepEqual(clicks, [wrapper, picked]);

    // Selecting a disabled option fails with TARGET_DISABLED without clicking it.
    noWait(t);
    clicks.length = 0;
    assert.equal(
      (await select(wrapper, '禁用分类')).reasonCode,
      'TARGET_DISABLED',
    );
    assert.deepEqual(clicks, [wrapper]);
  }

  // 4. Element Plus pagination .el-pagination__sizes page-size selector ("10条/页" -> "20条/页").
  {
    const { el, body, select, clicks } = dom();
    const selectedItem = el('div', {
      classes: 'el-select__selected-item el-select__placeholder',
      label: '10条/页',
    });
    const wrapper = el(
      'div',
      {
        classes: 'el-select__wrapper',
        attrs: {
          role: 'combobox',
          'aria-controls': 'el-id-pager-sizes',
          'aria-expanded': 'false',
        },
      },
      el('div', { classes: 'el-select__selection' }, selectedItem),
    );
    const page20 = option(el, '20条/页', {
      onClick: () => {
        selectedItem.label = '20条/页';
        wrapper.attrs['aria-expanded'] = 'false';
        popper.attrs['aria-hidden'] = 'true';
      },
    });
    const popper = el(
      'div',
      {
        attrs: { id: 'el-id-pager-sizes', 'aria-hidden': 'true' },
        classes: 'el-popper el-select__popper',
      },
      el(
        'div',
        { classes: 'el-select-dropdown' },
        option(el, '10条/页'),
        page20,
        option(el, '50条/页'),
      ),
    );
    wrapper.onClick = () => {
      wrapper.attrs['aria-expanded'] = 'true';
      popper.attrs['aria-hidden'] = 'false';
    };
    body.append(
      el(
        'div',
        { classes: 'el-pagination' },
        el(
          'span',
          { classes: 'el-pagination__sizes' },
          el('div', { classes: 'el-select' }, wrapper),
        ),
      ),
    );
    body.append(popper);
    assert.deepEqual(await select(wrapper, '20条/页'), {
      status: 'succeeded',
    });
    assert.deepEqual(clicks, [wrapper, page20]);
  }
});

test('oversized lists are a scan limit, not evidence of ambiguity', async () => {
  const { el, trigger, popup, select, clicks } = elementFixture();
  for (let i = 0; i <= 3000; i++) popup.append(option(el, `option ${i}`));
  assert.equal(
    (await select(trigger, 'missing')).reasonCode,
    'OPTION_SCAN_LIMIT',
  );
  assert.deepEqual(clicks, [trigger]);
});

test('the dispatch guard blocks a submit child added after preflight, and a native submit during the click', async () => {
  for (const mutation of ['late_button', 'request_submit']) {
    const { el, body, trigger, popup, select, fire, clicks } = elementFixture();
    const form = el('form');
    body.append(form);
    let submitted = 0;
    const picked = option(el, '启用');
    if (mutation === 'late_button') {
      picked.beforeDispatch = () => {
        const child = el('button', {
          label: '启用',
          onClick: () => {
            submitted++;
          },
        });
        picked.label = '';
        picked.append(child);
        return child;
      };
    } else {
      picked.onClick = () => {
        if (fire('submit', form)) submitted++;
      };
    }
    popup.append(picked);
    assert.equal((await select(trigger, '启用')).reasonCode, 'POLICY_DENIED');
    assert.equal(submitted, 0);
    if (mutation === 'late_button') assert.deepEqual(clicks, [trigger]);
  }
});

test('the same dispatch guard refuses an opener that becomes a native submit button', async () => {
  const { el, body, select, clicks } = dom();
  const trigger = el('button', {
    attrs: { type: 'button', role: 'combobox', 'aria-controls': 'actions' },
    label: '操作类型',
  });
  body.append(el('form', {}, trigger));
  body.append(
    el('ul', { attrs: { hidden: '', id: 'actions', role: 'listbox' } }),
  );
  trigger.beforeDispatch = () => {
    trigger.attrs.type = 'submit';
  };
  assert.equal((await select(trigger, '浏览')).reasonCode, 'POLICY_DENIED');
  assert.deepEqual(clicks, []);
});

test('newly ambiguous options at dispatch are refused, even if the pinned row remains attached', async () => {
  const { el, trigger, popup, select, clicks } = elementFixture();
  const item = option(el, '启用');
  item.beforeDispatch = () => popup.append(option(el, '启用'));
  popup.append(item);
  assert.equal((await select(trigger, '启用')).reasonCode, 'OPTION_AMBIGUOUS');
  assert.deepEqual(clicks, [trigger]);
});

test('temporary or unstable value changes are not successful (including during snapshot capture)', async () => {
  for (const when of ['after-click', 'unstable', 'at-capture']) {
    const { el, trigger, popup, select } = elementFixture();
    popup.append(
      option(el, '启用', {
        onClick: () => {
          trigger.value = '启用';
          if (when === 'after-click')
            setTimeout(() => {
              trigger.value = '默认';
            }, 100);
        },
      }),
    );
    const result = await select(trigger, '启用', {
      async settleAfterClick() {
        return { stable: when !== 'unstable' };
      },
      async captureSelection() {
        if (when === 'at-capture') trigger.value = '默认';
      },
    });
    assert.equal(result.reasonCode, 'OPTION_NOT_APPLIED');
  }
});

test('a closed popup or an unchanged/wrong display is not verification', async (t) => {
  noWait(t);
  const { el, trigger, popup, select, clicks } = elementFixture();
  const picked = option(el, '启用', {
    onClick: () => {
      popup.attrs.hidden = '';
      trigger.value = '错误值';
    },
  });
  popup.append(picked);
  assert.equal(
    (await select(trigger, '启用')).reasonCode,
    'OPTION_NOT_APPLIED',
  );
  assert.deepEqual(clicks, [trigger, picked]);
});

test('an already displayed label, including one changed on open, is not attributed to a choice', async () => {
  for (const initiallySelected of [true, false]) {
    const { el, trigger, popup, select, clicks } = elementFixture();
    if (initiallySelected) trigger.value = '启用';
    else {
      const open = trigger.onClick;
      trigger.onClick = () => {
        open();
        trigger.value = '启用';
      };
    }
    popup.append(option(el, '启用'));
    assert.equal(
      (await select(trigger, '启用')).reasonCode,
      'OPTION_NOT_APPLIED',
    );
    assert.deepEqual(clicks, [trigger]);
  }
});

test('replacing the unique option after policy inspection does not retarget the click', async () => {
  const { el, trigger, popup, select, clicks } = elementFixture();
  const picked = option(el, '新值');
  popup.append(picked);
  const result = await select(trigger, '新值', {
    async authorizeClick(candidate) {
      if (candidate.value === picked) {
        picked.remove();
        popup.append(option(el, '新值'));
      }
      return null;
    },
  });
  assert.equal(result.reasonCode, 'VERSION_CONFLICT');
  assert.deepEqual(clicks, [trigger]);
});

test('an attempted custom option click can time out without another dispatch', async () => {
  const { el, trigger, popup, select, clicks, grants } = elementFixture();
  const item = option(el, '启用', {
    onClick: () => {
      throw new Error('Timeout after option activation');
    },
  });
  popup.append(item);
  const dispatched = [];
  await assert.rejects(
    select(trigger, '启用', {
      onWriteDispatch: () => dispatched.push(grants.at(-1)),
    }),
    /Timeout after option activation/,
  );
  assert.deepEqual(dispatched, [trigger, item]);
  assert.deepEqual(clicks, [trigger, item]);
});

test('abort between the two clicks leaves the option untouched', async () => {
  const { el, trigger, popup, select, clicks } = elementFixture();
  const controller = new AbortController();
  trigger.onClick = () => controller.abort();
  popup.append(option(el, '启用'));
  let dispatches = 0;
  await assert.rejects(
    select(trigger, '启用', {
      signal: controller.signal,
      onWriteDispatch: () => dispatches++,
    }),
    /USER_CANCELLED/,
  );
  assert.deepEqual(clicks, [trigger]);
  assert.equal(dispatches, 1);
});

test('declared duplicate ARIA IDs do not permit a fallback to a different dropdown', () => {
  const { el, body } = dom();
  const trigger = el('input', {
    attrs: { role: 'combobox', 'aria-controls': 'list' },
  });
  body.append(trigger);
  body.append(el('div', { attrs: { id: 'list', role: 'listbox' } }));
  body.append(el('div', { attrs: { id: 'list', role: 'listbox' } }));
  const probe = createCustomSelectProbe(trigger, 'x');
  assert.ok(probe);
  assert.equal(probe.findOption().kind, 'popup_ambiguous');
});

test('an Element Plus multiple select without tags is refused: before opening when its dropdown is linked, otherwise closed again after opening', async (t) => {
  const multipleSelect = (el, { linked }) => {
    const combo = el('input', {
      classes: 'el-select__input',
      attrs: {
        role: 'combobox',
        'aria-expanded': 'false',
        ...(linked ? { 'aria-controls': 'ep-empty-multi' } : {}),
      },
      style: { opacity: '0' },
    });
    const wrapper = el(
      'div',
      { classes: 'el-select__wrapper' },
      el(
        'div',
        { classes: 'el-select__selection' },
        el(
          'div',
          {
            classes:
              'el-select__selected-item el-select__input-wrapper is-hidden',
          },
          combo,
        ),
        el('div', {
          classes:
            'el-select__selected-item el-select__placeholder is-transparent',
          label: '请选择',
        }),
      ),
    );
    // Element Plus marks only the dropdown as multiple until a tag exists.
    const popper = el(
      'div',
      {
        classes: 'el-popper el-select__popper',
        attrs: { 'aria-hidden': 'true' },
        style: { display: 'none' },
      },
      el(
        'div',
        { classes: 'el-select-dropdown is-multiple' },
        el(
          'ul',
          { attrs: { id: 'ep-empty-multi', role: 'listbox' } },
          option(el, '启用'),
        ),
      ),
    );
    wrapper.onClick = () => {
      combo.attrs['aria-expanded'] = 'true';
      delete popper.style.display;
      popper.attrs['aria-hidden'] = 'false';
    };
    combo.onKey = (key) => {
      if (key !== 'Escape') return;
      combo.attrs['aria-expanded'] = 'false';
      popper.style.display = 'none';
      popper.attrs['aria-hidden'] = 'true';
    };
    return {
      combo,
      wrapper,
      popper,
      owner: el('div', { classes: 'el-select' }, wrapper),
    };
  };

  // Linked by aria-controls: refused before any click.
  {
    const { el, body, select, clicks, presses } = dom();
    const { wrapper, owner, popper } = multipleSelect(el, { linked: true });
    body.append(owner);
    body.append(popper);
    assert.equal(
      (await select(wrapper, '启用')).reasonCode,
      'SELECT_TARGET_UNSUPPORTED',
    );
    assert.deepEqual(clicks, []);
    assert.deepEqual(presses, []);
  }

  // Not linked: only opening reveals it; the dropdown this action opened is
  // closed with Escape on the select's own input, and no option is clicked.
  {
    noWait(t);
    const { el, body, select, clicks, presses } = dom();
    const { combo, wrapper, owner, popper } = multipleSelect(el, {
      linked: false,
    });
    body.append(owner);
    body.append(popper);
    const result = await select(wrapper, '启用');
    assert.equal(result.reasonCode, 'SELECT_TARGET_UNSUPPORTED');
    assert.deepEqual(clicks, [wrapper]);
    assert.deepEqual(presses, [[combo, 'Escape']]);
    assert.equal(popper.style.display, 'none');
  }
});

test('Element Plus 2.0-2.4 (.select-trigger / .el-input without .el-select__wrapper) supports aria-describedby, teleported body delta matching, pagination sizes, and rejects multiselect/disabled', async (t) => {
  // 1. aria-describedby linked teleported popper + pre-existing decoy + disabled option/input
  {
    const { el, body, select, clicks } = dom();
    const input = el('input', {
      classes: 'el-input__inner',
      attrs: { readonly: '', placeholder: '请选择' },
      value: '',
    });
    const innerWrapper = el('div', { classes: 'el-input__wrapper' }, input);
    const elInput = el(
      'div',
      { classes: 'el-input el-input--suffix' },
      innerWrapper,
    );
    const trigger = el(
      'div',
      { classes: 'select-trigger el-tooltip__trigger' },
      elInput,
    );
    const owner = el('div', { classes: 'el-select' }, trigger);
    const agent = option(el, 'Agent', {
      onClick: () => {
        input.value = 'Agent';
        popper.style.display = 'none';
        popper.attrs['aria-hidden'] = 'true';
        elInput.classes.delete('is-focus');
        delete trigger.attrs['aria-describedby'];
      },
    });
    const disabledItem = option(el, '已归档', { classes: 'is-disabled' });
    const popper = el(
      'div',
      {
        classes: 'el-popper is-pure is-light el-select__popper',
        attrs: { id: 'el-id-24-task', role: 'tooltip', 'aria-hidden': 'true' },
        style: { display: 'none' },
      },
      el(
        'div',
        { classes: 'el-select-dropdown' },
        el(
          'ul',
          { classes: 'el-select-dropdown__list' },
          agent,
          option(el, 'Workflow'),
          disabledItem,
        ),
      ),
    );
    let decoyClicks = 0;
    const decoy = el(
      'div',
      { classes: 'el-popper el-select__popper' },
      el(
        'div',
        { classes: 'el-select-dropdown' },
        option(el, 'Agent', {
          onClick: () => {
            decoyClicks++;
          },
        }),
      ),
    );
    trigger.onClick = () => {
      delete popper.style.display;
      popper.attrs['aria-hidden'] = 'false';
      elInput.classes.add('is-focus');
      trigger.attrs['aria-describedby'] = 'el-id-24-task';
    };
    body.append(owner);
    body.append(decoy);
    body.append(popper);

    assert.deepEqual(await select(trigger, 'Agent'), { status: 'succeeded' });
    assert.deepEqual(clicks, [trigger, agent]);
    assert.equal(input.value, 'Agent');
    assert.equal(decoyClicks, 0);

    // Disabled option returns TARGET_DISABLED without clicking it.
    noWait(t);
    clicks.length = 0;
    assert.equal(
      (await select(trigger, '已归档')).reasonCode,
      'TARGET_DISABLED',
    );
    assert.deepEqual(clicks, [trigger]);

    // Disabled .el-input prevents even opening the select.
    clicks.length = 0;
    elInput.classes.add('is-disabled');
    assert.equal(
      (await select(trigger, 'Workflow')).reasonCode,
      'TARGET_DISABLED',
    );
    assert.deepEqual(clicks, []);
  }

  // 2. Unlinked Element Plus 2.0-2.4 pagination .el-pagination__sizes (teleported body delta matching)
  {
    const { el, body, select, clicks } = dom();
    const input = el('input', {
      classes: 'el-input__inner',
      attrs: { readonly: '', placeholder: '请选择' },
      value: '10条/页',
    });
    const elInput = el(
      'div',
      { classes: 'el-input el-input--small el-input--suffix' },
      el('div', { classes: 'el-input__wrapper' }, input),
    );
    const trigger = el(
      'div',
      { classes: 'select-trigger el-tooltip__trigger' },
      elInput,
    );
    const page20 = option(el, '20条/页', {
      onClick: () => {
        input.value = '20条/页';
        popper.style.display = 'none';
        popper.attrs['aria-hidden'] = 'true';
        elInput.classes.delete('is-focus');
      },
    });
    const popper = el(
      'div',
      {
        classes: 'el-popper el-select__popper',
        attrs: { role: 'tooltip', 'aria-hidden': 'true' },
        style: { display: 'none' },
      },
      el(
        'div',
        { classes: 'el-select-dropdown' },
        option(el, '10条/页'),
        page20,
        option(el, '50条/页'),
      ),
    );
    // Pre-existing visible unrelated dropdown in body must be ignored even after is-focus is added.
    const preexistingDecoy = el(
      'div',
      { classes: 'el-popper el-select__popper' },
      el('div', { classes: 'el-select-dropdown' }, option(el, '20条/页')),
    );
    trigger.onClick = () => {
      elInput.classes.add('is-focus');
      delete popper.style.display;
      popper.attrs['aria-hidden'] = 'false';
    };
    body.append(
      el(
        'div',
        { classes: 'el-pagination' },
        el(
          'span',
          { classes: 'el-pagination__sizes' },
          el('div', { classes: 'el-select el-select--small' }, trigger),
        ),
      ),
    );
    body.append(preexistingDecoy);
    body.append(popper);

    assert.deepEqual(await select(trigger, '20条/页'), { status: 'succeeded' });
    assert.deepEqual(clicks, [trigger, page20]);
    assert.equal(input.value, '20条/页');
  }

  // 3. Already-open Element Plus 2.0-2.4 select (.is-focus on the .el-input
  //    root, which el-select binds to its visible state) skips opener click
  {
    const { el, body, select, clicks } = dom();
    const input = el('input', {
      classes: 'el-input__inner',
      attrs: { readonly: '' },
      value: '',
    });
    const innerWrapper = el('div', { classes: 'el-input__wrapper' }, input);
    const trigger = el(
      'div',
      { classes: 'select-trigger' },
      el('div', { classes: 'el-input is-focus' }, innerWrapper),
    );
    const workflow = option(el, 'Workflow', {
      onClick: () => {
        input.value = 'Workflow';
      },
    });
    body.append(el('div', { classes: 'el-select' }, trigger));
    body.append(
      el(
        'div',
        { classes: 'el-popper el-select__popper' },
        el('div', { classes: 'el-select-dropdown' }, workflow),
      ),
    );
    assert.deepEqual(await select(trigger, 'Workflow'), {
      status: 'succeeded',
    });
    assert.deepEqual(clicks, [workflow]);
  }

  // 3b. A focused but closed Element Plus 2.0-2.4 select: el-input marks
  //     keyboard focus on .el-input__wrapper (it keeps it right after a pick).
  //     That is not an open list, so the opener is still clicked.
  {
    const { el, body, select, clicks } = dom();
    const input = el('input', {
      classes: 'el-input__inner',
      attrs: { readonly: '' },
      value: 'Agent',
    });
    const elInput = el(
      'div',
      { classes: 'el-input' },
      el('div', { classes: 'el-input__wrapper is-focus' }, input),
    );
    const trigger = el('div', { classes: 'select-trigger' }, elInput);
    const workflow = option(el, 'Workflow', {
      onClick: () => {
        input.value = 'Workflow';
        popper.style.display = 'none';
        elInput.classes.delete('is-focus');
      },
    });
    const popper = el(
      'div',
      { classes: 'el-popper el-select__popper', style: { display: 'none' } },
      el('div', { classes: 'el-select-dropdown' }, workflow),
    );
    trigger.onClick = () => {
      delete popper.style.display;
      elInput.classes.add('is-focus');
    };
    body.append(el('div', { classes: 'el-select' }, trigger));
    body.append(popper);
    assert.deepEqual(await select(trigger, 'Workflow'), {
      status: 'succeeded',
    });
    assert.deepEqual(clicks, [trigger, workflow]);
  }

  // 4. Direct .el-select > .el-input > .el-input__wrapper (without .select-trigger)
  {
    const { el, body, select, clicks } = dom();
    const input = el('input', {
      classes: 'el-input__inner',
      attrs: { readonly: '' },
      value: '',
    });
    const innerWrapper = el('div', { classes: 'el-input__wrapper' }, input);
    const elInput = el('div', { classes: 'el-input' }, innerWrapper);
    const picked = option(el, 'P1 高优', {
      onClick: () => {
        input.value = 'P1 高优';
      },
    });
    const popper = el(
      'div',
      { classes: 'el-popper el-select__popper', style: { display: 'none' } },
      el('div', { classes: 'el-select-dropdown' }, picked),
    );
    innerWrapper.onClick = () => {
      delete popper.style.display;
    };
    body.append(el('div', { classes: 'el-select' }, elInput));
    body.append(popper);
    assert.deepEqual(await select(elInput, 'P1 高优'), { status: 'succeeded' });
    assert.deepEqual(clicks, [innerWrapper, picked]);
  }

  // 5. Element Plus 2.0-2.4 empty multi-select without tags:
  //    refused before opening when linked via aria-describedby, else dismissed with Escape on input.el-input__inner
  for (const linked of [true, false]) {
    const { el, body, select, clicks, presses } = dom();
    const input = el('input', {
      classes: 'el-input__inner',
      attrs: { readonly: '' },
      value: '',
    });
    const trigger = el(
      'div',
      {
        classes: 'select-trigger el-tooltip__trigger',
        attrs: linked ? { 'aria-describedby': 'ep24-multi-popper' } : {},
      },
      el('div', { classes: 'el-input' }, input),
    );
    const popper = el(
      'div',
      {
        classes: 'el-popper el-select__popper',
        attrs: { id: 'ep24-multi-popper', 'aria-hidden': 'true' },
        style: { display: 'none' },
      },
      el(
        'div',
        { classes: 'el-select-dropdown is-multiple' },
        option(el, '高危'),
      ),
    );
    trigger.onClick = () => {
      delete popper.style.display;
      popper.attrs['aria-hidden'] = 'false';
    };
    input.onKey = (key) => {
      if (key !== 'Escape') return;
      popper.style.display = 'none';
      popper.attrs['aria-hidden'] = 'true';
    };
    body.append(el('div', { classes: 'el-select' }, trigger));
    body.append(popper);
    const result = await select(trigger, '高危');
    assert.equal(result.reasonCode, 'SELECT_TARGET_UNSUPPORTED');
    if (linked) {
      assert.deepEqual(clicks, []);
      assert.deepEqual(presses, []);
    } else {
      assert.deepEqual(clicks, [trigger]);
      assert.deepEqual(presses, [[input, 'Escape']]);
      assert.equal(popper.style.display, 'none');
    }
  }
});

test('a failed select_option closes only the list it opened, with Escape on the select input', async () => {
  function build(el, body, { open, escapeCloses }) {
    const input = el('input', {
      classes: 'el-input__inner',
      attrs: { readonly: '', placeholder: '请选择' },
      value: '',
    });
    const elInput = el(
      'div',
      { classes: open ? 'el-input is-focus' : 'el-input' },
      el('div', { classes: 'el-input__wrapper' }, input),
    );
    const trigger = el('div', { classes: 'select-trigger' }, elInput);
    const popper = el(
      'div',
      {
        classes: 'el-popper el-select__popper',
        style: open ? {} : { display: 'none' },
      },
      el(
        'div',
        { classes: 'el-select-dropdown' },
        option(el, 'Agent'),
        option(el, '已归档', { classes: 'is-disabled' }),
      ),
    );
    trigger.onClick = () => {
      delete popper.style.display;
      elInput.classes.add('is-focus');
    };
    input.onKey = (key) => {
      if (key !== 'Escape' || !escapeCloses) return;
      popper.style.display = 'none';
      elInput.classes.delete('is-focus');
    };
    body.append(el('div', { classes: 'el-select' }, trigger));
    body.append(popper);
    return { trigger, input, popper };
  }

  // Not found and disabled: the list this call opened is closed again.
  for (const [label, code] of [
    ['不存在', 'OPTION_NOT_FOUND'],
    ['已归档', 'TARGET_DISABLED'],
  ]) {
    const { el, body, select, clicks, presses } = dom();
    const { trigger, input, popper } = build(el, body, {
      open: false,
      escapeCloses: true,
    });
    const result = await select(trigger, label);
    assert.equal(result.reasonCode, code);
    assert.deepEqual(clicks, [trigger], 'nothing else on the page is clicked');
    assert.deepEqual(presses, [[input, 'Escape']]);
    assert.equal(popper.style.display, 'none');
  }

  // A list that was open before the call stays open.
  {
    const { el, body, select, clicks, presses } = dom();
    const { trigger, popper } = build(el, body, {
      open: true,
      escapeCloses: true,
    });
    const result = await select(trigger, '不存在');
    assert.equal(result.reasonCode, 'OPTION_NOT_FOUND');
    assert.deepEqual(clicks, []);
    assert.deepEqual(presses, []);
    assert.notEqual(popper.style.display, 'none');
  }

  // Escape that does not close the list: reported, never clicked away.
  {
    const { el, body, select, clicks, presses } = dom();
    const { trigger, input, popper } = build(el, body, {
      open: false,
      escapeCloses: false,
    });
    const result = await select(trigger, '不存在');
    assert.equal(result.reasonCode, 'OPTION_NOT_FOUND');
    assert.match(result.reason, /未能用 Escape 关闭/);
    assert.deepEqual(clicks, [trigger]);
    assert.deepEqual(presses, [[input, 'Escape']]);
    assert.notEqual(popper.style.display, 'none');
  }
});

test('el-cascader is cleanly refused by select_option with guidance to use click step-by-step', async () => {
  const { el, body, select, clicks } = dom();
  const input = el('input', {
    classes: 'el-input__inner',
    attrs: { readonly: '', placeholder: '请选择业务分类' },
    value: '',
  });
  const cascader = el(
    'div',
    {
      classes: 'el-cascader el-tooltip__trigger',
      attrs: { role: 'combobox', 'aria-owns': 'cascader-panel' },
    },
    el('div', { classes: 'el-input' }, input),
  );
  body.append(cascader);
  body.append(
    el('div', {
      classes: 'el-popper el-cascader__dropdown',
      attrs: { id: 'cascader-panel', role: 'listbox' },
    }),
  );

  const result = await select(cascader, '安全运营');
  assert.equal(result.status, 'failed');
  assert.equal(result.reasonCode, 'SELECT_TARGET_UNSUPPORTED');
  assert.match(result.reason, /el-cascader/);
  assert.match(result.reason, /click/);
  assert.deepEqual(clicks, []);
});

test('expanded standalone options are refused before clicking with explicit click guidance', async () => {
  const { el, body, select, clicks } = dom();
  const ariaOpt = el('li', { attrs: { role: 'option' }, label: '200条/页' });
  const elOpt = option(el, '启用状态');
  const antOpt = el('div', {
    classes: 'ant-select-item ant-select-item-option',
    label: '工作流名称',
  });
  body.append(el('ul', { attrs: { role: 'listbox' } }, ariaOpt));
  body.append(el('div', { classes: 'el-select-dropdown' }, elOpt));
  body.append(el('div', { classes: 'ant-select-dropdown' }, antOpt));

  for (const target of [ariaOpt, elOpt, antOpt]) {
    const result = await select(target, target.label);
    assert.equal(result.status, 'failed');
    assert.equal(result.reasonCode, 'SELECT_TARGET_UNSUPPORTED');
    assert.match(result.reason, /选项/);
    assert.match(result.reason, /click/);
  }
  assert.deepEqual(clicks, []);
});

test('AntD supports .ant-select-arrow binding, selector-less fallback, v3 rendered display, and refuses .ant-select-clear', async () => {
  // 1. .ant-select-arrow binds to .ant-select-selector while .ant-select-clear is refused pre-click
  {
    const { el, body, select, clicks } = dom();
    const display = el('span', {
      classes: 'ant-select-selection-item',
      label: '工作流名称',
    });
    const selector = el('div', { classes: 'ant-select-selector' }, display);
    const arrowIcon = el('span', { label: '▾' });
    const arrow = el('span', { classes: 'ant-select-arrow' }, arrowIcon);
    const clear = el('span', { classes: 'ant-select-clear', label: '×' });
    const root = el('div', { classes: 'ant-select' }, selector, arrow, clear);
    const targetOption = el(
      'div',
      {
        classes: 'ant-select-item ant-select-item-option',
        onClick: () => {
          display.label = '资产IP';
          popup.classes.add('ant-select-dropdown-hidden');
        },
      },
      el('div', { classes: 'ant-select-item-option-content', label: '资产IP' }),
    );
    const popup = el(
      'div',
      { classes: 'ant-select-dropdown ant-select-dropdown-hidden' },
      targetOption,
    );
    selector.onClick = () => {
      popup.classes.delete('ant-select-dropdown-hidden');
    };
    body.append(root);
    body.append(popup);

    // .ant-select-clear is strictly refused before clicking
    const clearRes = await select(clear, '资产IP');
    assert.equal(clearRes.reasonCode, 'SELECT_TARGET_UNSUPPORTED');
    assert.deepEqual(clicks, []);

    // .ant-select-arrow (and its descendant icon) delegates to .ant-select-selector
    assert.deepEqual(await select(arrowIcon, '资产IP'), {
      status: 'succeeded',
    });
    assert.deepEqual(clicks, [selector, targetOption]);
  }

  // 2. AntD v3 .ant-select-selection__rendered display fallback (stripping placeholder/search)
  {
    const { el, body, select, clicks } = dom();
    const placeholder = el('div', {
      classes: 'ant-select-selection__placeholder',
      label: '请选择',
    });
    const valueSpan = el('span', { label: '' });
    const rendered = el(
      'div',
      { classes: 'ant-select-selection__rendered' },
      placeholder,
      valueSpan,
      el('div', { classes: 'ant-select-search', label: 'ignored' }),
    );
    const selection = el('div', { classes: 'ant-select-selection' }, rendered);
    const root = el('div', { classes: 'ant-select' }, selection);
    const item = el('li', {
      classes: 'ant-select-dropdown-menu-item',
      label: '启用状态',
      onClick: () => {
        placeholder.style.display = 'none';
        valueSpan.label = '启用状态';
        popup.style.display = 'none';
      },
    });
    const popup = el(
      'div',
      { classes: 'ant-select-dropdown', style: { display: 'none' } },
      item,
    );
    selection.onClick = () => {
      delete popup.style.display;
    };
    body.append(root);
    body.append(popup);

    assert.deepEqual(await select(selection, '启用状态'), {
      status: 'succeeded',
    });
    assert.deepEqual(clicks, [selection, item]);
  }

  // 3. Selector-less .ant-select falls back to [role="combobox"] or owner
  {
    const { el, body, select, clicks } = dom();
    const display = el('span', { label: '旧值' });
    const combo = el('div', { attrs: { role: 'combobox' } }, display);
    const root = el('div', { classes: 'ant-select' }, combo);
    const item = el('div', {
      classes: 'ant-select-item-option',
      label: '新值',
      onClick: () => {
        display.label = '新值';
        popup.style.display = 'none';
      },
    });
    const popup = el(
      'div',
      { classes: 'ant-select-dropdown', style: { display: 'none' } },
      item,
    );
    combo.onClick = () => {
      delete popup.style.display;
    };
    body.append(root);
    body.append(popup);

    assert.deepEqual(await select(root, '新值'), { status: 'succeeded' });
    assert.deepEqual(clicks, [combo, item]);
  }
});

test('pagination outer containers unwrap a unique child select while rejecting ambiguous containers or quick-jumper inputs', async () => {
  // 1. .ant-pagination-options-size-changer unwraps inner .ant-select
  {
    const { el, body, select, clicks } = dom();
    const display = el('span', {
      classes: 'ant-select-selection-item',
      label: '10 条/页',
    });
    const selector = el('div', { classes: 'ant-select-selector' }, display);
    const antSelect = el('div', { classes: 'ant-select' }, selector);
    const sizeChanger = el(
      'div',
      { classes: 'ant-pagination-options-size-changer' },
      antSelect,
    );
    const jumper = el(
      'div',
      { classes: 'ant-pagination-options-quick-jumper' },
      el('input', { value: '1' }),
    );
    const optionsBox = el(
      'div',
      { classes: 'ant-pagination-options' },
      sizeChanger,
      jumper,
    );
    const opt20 = el(
      'div',
      {
        classes: 'ant-select-item-option',
        onClick: () => {
          display.label = '20 条/页';
          popup.style.display = 'none';
        },
      },
      el('div', {
        classes: 'ant-select-item-option-content',
        label: '20 条/页',
      }),
    );
    const popup = el(
      'div',
      { classes: 'ant-select-dropdown', style: { display: 'none' } },
      opt20,
    );
    selector.onClick = () => {
      delete popup.style.display;
    };
    body.append(optionsBox);
    body.append(popup);

    // Quick-jumper input inside .ant-pagination-options must NOT unwrap
    assert.equal(
      (await select(jumper.children[0], '20 条/页')).reasonCode,
      'SELECT_TARGET_UNSUPPORTED',
    );
    assert.deepEqual(clicks, []);

    // Outer .ant-pagination-options-size-changer unwraps to inner .ant-select
    assert.deepEqual(await select(sizeChanger, '20条/页'), {
      status: 'succeeded',
    });
    assert.deepEqual(clicks, [selector, opt20]);
  }

  // 2. .el-pagination__sizes unwraps unique .el-select, refuses when 2 selects exist
  {
    const { el, body, select, clicks } = dom();
    const input = el('input', {
      classes: 'el-input__inner',
      attrs: { readonly: '' },
      value: '10条/页',
    });
    const trigger = el(
      'div',
      { classes: 'select-trigger' },
      el('div', { classes: 'el-input' }, input),
    );
    const sizes = el(
      'span',
      { classes: 'el-pagination__sizes' },
      el('div', { classes: 'el-select' }, trigger),
    );
    const opt50 = option(el, '50条/页', {
      onClick: () => {
        input.value = '50条/页';
        popup.style.display = 'none';
      },
    });
    const popup = el(
      'div',
      { classes: 'el-select-dropdown', style: { display: 'none' } },
      opt50,
    );
    trigger.onClick = () => {
      delete popup.style.display;
    };
    body.append(sizes);
    body.append(popup);

    assert.deepEqual(await select(sizes, '50条/页'), { status: 'succeeded' });
    assert.deepEqual(clicks, [trigger, opt50]);

    // Adding a second select makes the container ambiguous -> refused
    sizes.append(el('div', { classes: 'el-select' }));
    clicks.length = 0;
    assert.equal(
      (await select(sizes, '50条/页')).reasonCode,
      'SELECT_TARGET_UNSUPPORTED',
    );
    assert.deepEqual(clicks, []);
  }
});

test('Element Plus <el-select-v2>, single-select .el-tag badge, non-wrapper display fallback, and caret .is-reverse open state all work', async () => {
  // 1. <el-select-v2> with .el-select-v2__wrapper, .el-select-v2__placeholder, .el-select-dropdown__option-item
  {
    const { el, body, select, clicks } = dom();
    const placeholder = el('span', {
      classes: 'el-select-v2__placeholder is-transparent',
      label: '请选择资产分组',
    });
    const combo = el('input', {
      classes: 'el-select-v2__combobox-input',
      attrs: { role: 'combobox', 'aria-expanded': 'false' },
      style: { opacity: '0' },
    });
    const wrapper = el(
      'div',
      { classes: 'el-select-v2__wrapper' },
      el(
        'div',
        { classes: 'el-select-v2__selection' },
        el(
          'div',
          {
            classes: 'el-select-v2__selected-item el-select-v2__input-wrapper',
          },
          combo,
        ),
        placeholder,
      ),
    );
    const root = el('div', { classes: 'el-select-v2' }, wrapper);
    const opt = el('div', {
      classes: 'el-select-dropdown__option-item',
      attrs: { role: 'option' },
      label: '资产分组-05',
      onClick: () => {
        placeholder.classes.delete('is-transparent');
        placeholder.label = '资产分组-05';
        combo.attrs['aria-expanded'] = 'false';
        popper.style.display = 'none';
      },
    });
    const popper = el(
      'div',
      {
        classes: 'el-popper el-select__popper el-select-v2__popper',
        style: { display: 'none' },
      },
      el('div', { classes: 'el-select-dropdown' }, opt),
    );
    wrapper.onClick = () => {
      combo.attrs['aria-expanded'] = 'true';
      delete popper.style.display;
    };
    body.append(root);
    body.append(popper);

    assert.deepEqual(await select(wrapper, '资产分组-05'), {
      status: 'succeeded',
    });
    assert.deepEqual(clicks, [wrapper, opt]);
  }

  // 2. Single-select .el-select with a plain .el-tag badge is NOT misclassified as multiselect
  {
    const { el, body, select, clicks } = dom();
    const input = el('input', {
      classes: 'el-input__inner',
      attrs: { readonly: '' },
      value: '资产 IP',
    });
    const trigger = el(
      'div',
      { classes: 'select-trigger' },
      el(
        'div',
        { classes: 'el-input' },
        el(
          'div',
          { classes: 'el-input__wrapper' },
          el('span', { classes: 'el-tag', label: '单选' }),
          input,
        ),
      ),
    );
    const picked = option(el, '工作流名称', {
      onClick: () => {
        input.value = '工作流名称';
        popup.style.display = 'none';
      },
    });
    const popup = el(
      'div',
      { classes: 'el-select-dropdown', style: { display: 'none' } },
      picked,
    );
    trigger.onClick = () => {
      delete popup.style.display;
    };
    body.append(el('div', { classes: 'el-select' }, trigger));
    body.append(popup);

    assert.deepEqual(await select(trigger, '工作流名称'), {
      status: 'succeeded',
    });
    assert.deepEqual(clicks, [trigger, picked]);
  }

  // 3. Element non-wrapper fallback without input.el-input__inner + caret .is-reverse skips opener
  {
    const { el, body, select, clicks } = dom();
    const labelSpan = el('span', { label: '初始项' });
    const caret = el('i', { classes: 'el-select__caret is-reverse' });
    const trigger = el(
      'div',
      { classes: 'select-trigger' },
      labelSpan,
      el('span', { classes: 'el-input__suffix' }, caret),
    );
    const opt = option(el, '目标项', {
      onClick: () => {
        labelSpan.label = '目标项';
        caret.classes.delete('is-reverse');
        popup.style.display = 'none';
      },
    });
    const popup = el('div', { classes: 'el-select-dropdown' }, opt);
    body.append(el('div', { classes: 'el-select' }, trigger));
    body.append(popup);

    assert.deepEqual(await select(trigger, '目标项'), { status: 'succeeded' });
    assert.deepEqual(
      clicks,
      [opt],
      'caret .is-reverse indicates already-open dropdown',
    );
  }
});

test('AntD and ARIA body portals ignore .ant-select-dropdown-hidden and preexisting decoys, while preserving aria-controls non-fallback and inline listbox stripping', async (t) => {
  // 1. AntD body portal ignores .ant-select-dropdown-hidden (even with opacity:1) & preexisting visible decoy
  {
    const { el, body, select, clicks } = dom();
    const display = el('span', {
      classes: 'ant-select-selection-item',
      label: '工作流名称',
    });
    const selector = el('div', { classes: 'ant-select-selector' }, display);
    const root = el('div', { classes: 'ant-select' }, selector);
    const hiddenByClassOnly = el(
      'div',
      { classes: 'ant-select-dropdown ant-select-dropdown-hidden' },
      el('div', { classes: 'ant-select-item-option', label: '资产IP' }),
    );
    const visibleDecoy = el(
      'div',
      { classes: 'ant-select-dropdown' },
      el('div', { classes: 'ant-select-item-option', label: '资产IP' }),
    );
    const realOpt = el(
      'div',
      {
        classes: 'ant-select-item-option',
        onClick: () => {
          display.label = '资产IP';
          realPopup.classes.add('ant-select-dropdown-hidden');
        },
      },
      el('div', { classes: 'ant-select-item-option-content', label: '资产IP' }),
    );
    const realPopup = el(
      'div',
      { classes: 'ant-select-dropdown ant-select-dropdown-hidden' },
      realOpt,
    );
    selector.onClick = () => {
      realPopup.classes.delete('ant-select-dropdown-hidden');
    };
    body.append(root);
    body.append(hiddenByClassOnly);
    body.append(visibleDecoy);
    body.append(realPopup);

    assert.deepEqual(await select(selector, '资产IP'), { status: 'succeeded' });
    assert.deepEqual(clicks, [selector, realOpt]);
  }

  // 2. Declared missing aria-controls NEVER falls back to another newly visible body dropdown
  {
    noWait(t);
    const { el, body, select, clicks } = dom();
    const display = el('span', {
      classes: 'ant-select-selection-item',
      label: '默认',
    });
    const selector = el(
      'div',
      { classes: 'ant-select-selector' },
      el('input', {
        attrs: { role: 'combobox', 'aria-controls': 'missing-id' },
        style: { opacity: '0' },
      }),
      display,
    );
    const otherPopup = el(
      'div',
      { classes: 'ant-select-dropdown', style: { display: 'none' } },
      el('div', { classes: 'ant-select-item-option', label: '启用' }),
    );
    selector.onClick = () => {
      delete otherPopup.style.display;
    };
    body.append(el('div', { classes: 'ant-select' }, selector));
    body.append(otherPopup);

    assert.equal(
      (await select(selector, '启用')).reasonCode,
      'OPTION_NOT_FOUND',
    );
    assert.deepEqual(clicks, [selector]);
  }

  // 3. Lazy-mounted aria-haspopup="listbox" button (without role="combobox" or aria-controls)
  {
    const { el, body, select, clicks } = dom();
    const trigger = el('button', {
      attrs: {
        type: 'button',
        'aria-haspopup': 'listbox',
        'aria-expanded': 'false',
      },
      label: 'CSV',
    });
    let chosenOpt = null;
    trigger.onClick = () => {
      chosenOpt = el('li', {
        attrs: { role: 'option' },
        label: 'JSON',
        onClick: () => {
          trigger.label = 'JSON';
          trigger.attrs['aria-expanded'] = 'false';
          listbox.remove();
        },
      });
      const listbox = el('ul', { attrs: { role: 'listbox' } }, chosenOpt);
      body.append(listbox);
      trigger.attrs['aria-expanded'] = 'true';
    };
    body.append(trigger);

    assert.deepEqual(await select(trigger, 'JSON'), { status: 'succeeded' });
    assert.deepEqual(clicks, [trigger, chosenOpt]);
  }

  // 4. Inline [role="listbox"] inside [role="combobox"] strips listbox text from trigger display value
  {
    const { el, body, select, clicks } = dom();
    const currentText = el('span', { label: '草稿' });
    const published = el('li', {
      attrs: { role: 'option' },
      label: '已发布',
      onClick: () => {
        currentText.label = '已发布';
        inlineList.attrs.hidden = '';
      },
    });
    const inlineList = el(
      'ul',
      { attrs: { role: 'listbox', hidden: '' } },
      el('li', { attrs: { role: 'option' }, label: '草稿' }),
      published,
    );
    const combo = el(
      'div',
      { attrs: { role: 'combobox', 'aria-expanded': 'false' } },
      currentText,
      inlineList,
    );
    combo.onClick = () => {
      delete inlineList.attrs.hidden;
    };
    body.append(combo);

    assert.deepEqual(await select(combo, '已发布'), { status: 'succeeded' });
    assert.deepEqual(clicks, [combo, published]);
  }

  // 5. Bare input[role="combobox"] with no aria-controls/aria-haspopup/aria-expanded is still refused
  {
    const { el, body, select, clicks } = dom();
    const search = el('input', { attrs: { role: 'combobox' }, value: '' });
    body.append(search);
    assert.equal(
      (await select(search, '启用')).reasonCode,
      'SELECT_TARGET_UNSUPPORTED',
    );
    assert.deepEqual(clicks, []);
  }
});

test('two-tier canonicalization matches CJK/alnum and slash spacing without matching prefixes or pure English merges', async (t) => {
  // 1. "20条/页" matches "20 条/页" and verifies matchedLabel; already-selected rejects before clicking
  {
    const { el, body, select, clicks } = dom();
    const display = el('span', {
      classes: 'ant-select-selection-item',
      label: '10 条/页',
    });
    const selector = el('div', { classes: 'ant-select-selector' }, display);
    const opt20 = el(
      'div',
      {
        classes: 'ant-select-item-option',
        onClick: () => {
          display.label = '20 条/页';
          popup.style.display = 'none';
        },
      },
      el('div', {
        classes: 'ant-select-item-option-content',
        label: '20 条/页',
      }),
    );
    const optIp = el(
      'div',
      {
        classes: 'ant-select-item-option',
        onClick: () => {
          display.label = '资产 IP';
          popup.style.display = 'none';
        },
      },
      el('div', {
        classes: 'ant-select-item-option-content',
        label: '资产 IP',
      }),
    );
    const popup = el(
      'div',
      { classes: 'ant-select-dropdown', style: { display: 'none' } },
      opt20,
      optIp,
      el('div', { classes: 'ant-select-item-option', label: 'Foo Bar' }),
    );
    selector.onClick = () => {
      delete popup.style.display;
    };
    body.append(el('div', { classes: 'ant-select' }, selector));
    body.append(popup);

    assert.deepEqual(await select(selector, '20条/页'), {
      status: 'succeeded',
    });
    assert.deepEqual(clicks, [selector, opt20]);

    // Selecting "20条/页" again when display is already "20 条/页" fails with OPTION_NOT_APPLIED before clicking option
    clicks.length = 0;
    assert.equal(
      (await select(selector, '20条/页')).reasonCode,
      'OPTION_NOT_APPLIED',
    );
    assert.deepEqual(clicks, [selector]);

    // "资产IP" matches "资产 IP"
    clicks.length = 0;
    popup.style.display = 'none';
    assert.deepEqual(await select(selector, '资产IP'), { status: 'succeeded' });
    assert.deepEqual(clicks, [selector, optIp]);

    // Pure English concatenation "FooBar" must NOT match "Foo Bar"
    noWait(t);
    clicks.length = 0;
    popup.style.display = 'none';
    assert.equal(
      (await select(selector, 'FooBar')).reasonCode,
      'OPTION_NOT_FOUND',
    );
    assert.deepEqual(clicks, [selector]);
  }

  // 2. Duplicate Tier 2 canonical matches still return OPTION_AMBIGUOUS
  {
    noWait(t);
    const { el, trigger, popup, select, clicks } = elementFixture();
    popup.append(option(el, '20 条/页'));
    popup.append(option(el, '20 条 / 页'));
    assert.equal(
      (await select(trigger, '20条/页')).reasonCode,
      'OPTION_AMBIGUOUS',
    );
    assert.deepEqual(clicks, [trigger]);
  }
});

test('virtual list scrolling locates deep items, resets from non-zero scrollTop, detects disabled items, and cleans up missing items with Escape', async () => {
  function buildVirtualAnt(initialScrollTop = 0) {
    const page = dom();
    const { el, body } = page;
    const total = 80;
    const windowSize = 8;
    const rowHeight = 32;
    const items = Array.from({ length: total }, (_, idx) => ({
      label: `告警规则-${String(idx + 1).padStart(3, '0')}`,
      disabled: idx + 1 === 60,
    }));
    const display = el('span', {
      classes: 'ant-select-selection-item',
      label: '未选择',
    });
    const input = el('input', {
      classes: 'ant-select-selection-search-input',
      attrs: { role: 'combobox', 'aria-expanded': 'false' },
      style: { opacity: '0' },
    });
    const selector = el(
      'div',
      { classes: 'ant-select-selector' },
      input,
      display,
    );
    const root = el('div', { classes: 'ant-select' }, selector);
    let scrollEvents = 0;
    const holder = el('div', {
      classes: 'rc-virtual-list-holder',
      scrollHeight: total * rowHeight,
      clientHeight: windowSize * rowHeight,
      scrollTop: initialScrollTop,
    });
    const popup = el(
      'div',
      {
        classes: 'ant-select-dropdown ant-select-dropdown-hidden',
        style: { display: 'none' },
      },
      holder,
    );
    const render = () => {
      holder.children = [];
      const start = Math.min(
        total - windowSize,
        Math.max(0, Math.floor(holder.scrollTop / rowHeight)),
      );
      for (let i = start; i < start + windowSize; i++) {
        const entry = items[i];
        const row = el(
          'div',
          {
            classes: `ant-select-item-option${entry.disabled ? ' ant-select-item-option-disabled' : ''}`,
            onClick: () => {
              if (entry.disabled) return;
              display.label = entry.label;
              popup.classes.add('ant-select-dropdown-hidden');
              popup.style.display = 'none';
              input.attrs['aria-expanded'] = 'false';
            },
          },
          el('div', {
            classes: 'ant-select-item-option-content',
            label: entry.label,
          }),
        );
        holder.append(row);
      }
    };
    holder.onScroll = () => {
      scrollEvents++;
      render();
    };
    selector.onClick = () => {
      popup.classes.delete('ant-select-dropdown-hidden');
      delete popup.style.display;
      input.attrs['aria-expanded'] = 'true';
      render();
    };
    input.onKey = (key) => {
      if (key !== 'Escape') return;
      popup.classes.add('ant-select-dropdown-hidden');
      popup.style.display = 'none';
      input.attrs['aria-expanded'] = 'false';
    };
    body.append(root);
    body.append(popup);
    return {
      ...page,
      selector,
      input,
      display,
      holder,
      popup,
      getScrollEvents: () => scrollEvents,
    };
  }

  // 1. Deep item #55 found via scrolling
  {
    const f = buildVirtualAnt(0);
    assert.deepEqual(await f.select(f.selector, '告警规则-055'), {
      status: 'succeeded',
    });
    assert.equal(f.display.label, '告警规则-055');
    assert.ok(f.getScrollEvents() >= 5);
  }

  // 2. Non-zero initial scrollTop resets to 0 first to find item #002
  {
    const f = buildVirtualAnt(1800);
    assert.deepEqual(await f.select(f.selector, '告警规则-002'), {
      status: 'succeeded',
    });
    assert.equal(f.display.label, '告警规则-002');
  }

  // 3. Disabled item #060 returns TARGET_DISABLED and closes via Escape
  {
    const f = buildVirtualAnt(0);
    const res = await f.select(f.selector, '告警规则-060');
    assert.equal(res.reasonCode, 'TARGET_DISABLED');
    assert.deepEqual(f.presses, [[f.input, 'Escape']]);
    assert.equal(f.popup.style.display, 'none');
  }

  // 4. Missing item scans to bottom, returns OPTION_NOT_FOUND, and closes via Escape
  {
    const f = buildVirtualAnt(0);
    const res = await f.select(f.selector, '不存在的规则');
    assert.equal(res.reasonCode, 'OPTION_NOT_FOUND');
    assert.deepEqual(f.presses, [[f.input, 'Escape']]);
    assert.equal(f.popup.style.display, 'none');
  }
});

test('same-origin query/hash replaceState is allowed during applied() verification while path/origin changes and pre-choose URL drift still fail', async (t) => {
  // 1. Same-origin query + hash replaceState on option pick succeeds
  {
    const { el, doc, trigger, popup, select } = elementFixture();
    popup.append(
      option(el, '20条/页', {
        onClick: () => {
          trigger.value = '20条/页';
          doc.URL = 'https://fixture.test/page?pageSize=20#list';
        },
      }),
    );
    assert.deepEqual(await select(trigger, '20条/页'), { status: 'succeeded' });
  }

  // 2. Pathname or origin change fails applied() -> OPTION_NOT_APPLIED
  for (const nextUrl of [
    'https://fixture.test/other?pageSize=20',
    'https://evil.test/page?pageSize=20',
  ]) {
    noWait(t);
    const { el, doc, trigger, popup, select } = elementFixture();
    popup.append(
      option(el, '20条/页', {
        onClick: () => {
          trigger.value = '20条/页';
          doc.URL = nextUrl;
        },
      }),
    );
    assert.equal(
      (await select(trigger, '20条/页')).reasonCode,
      'OPTION_NOT_APPLIED',
    );
  }

  // 3. URL query drift BEFORE choose still fails preflight with VERSION_CONFLICT
  {
    const { el, doc, trigger, popup, select } = elementFixture();
    const origOpen = trigger.onClick;
    trigger.onClick = () => {
      origOpen();
      doc.URL = 'https://fixture.test/page?changed=before-choose';
    };
    popup.append(option(el, '启用'));
    assert.equal(
      (await select(trigger, '启用')).reasonCode,
      'VERSION_CONFLICT',
    );
  }
});

test('guardClick allows mousedown-selecting options that update value and close popup before click, while still blocking submit and no-op mousedown', async (t) => {
  // 1. mousedown immediately picks value and hides popup -> succeeds without false stale/no_change
  {
    const { el, trigger, popup, select } = elementFixture();
    const item = option(el, '钉钉告警', {
      onMouseDown: () => {
        trigger.value = '钉钉告警';
        popup.attrs.hidden = '';
      },
    });
    popup.append(item);
    assert.deepEqual(await select(trigger, '钉钉告警'), {
      status: 'succeeded',
    });
  }

  // 2. mousedown updates value while popup remains visible until click -> does NOT fail with no_change
  {
    const { el, trigger, popup, select } = elementFixture();
    const item = option(el, '邮件通知', {
      onMouseDown: () => {
        trigger.value = '邮件通知';
      },
    });
    popup.append(item);
    assert.deepEqual(await select(trigger, '邮件通知'), {
      status: 'succeeded',
    });
  }

  // 3. mousedown that triggers native submit is still blocked with POLICY_DENIED
  {
    const { el, body, trigger, popup, select, fire } = elementFixture();
    const form = el('form');
    body.append(form);
    let submitted = 0;
    const item = option(el, '危险项', {
      onMouseDown: () => {
        if (fire('submit', form)) submitted++;
      },
    });
    popup.append(item);
    assert.equal((await select(trigger, '危险项')).reasonCode, 'POLICY_DENIED');
    assert.equal(submitted, 0);
  }

  // 4. mousedown that closes popup without changing display value fails with OPTION_NOT_APPLIED
  {
    noWait(t);
    const { el, trigger, popup, select } = elementFixture();
    const item = option(el, '空响应项', {
      onMouseDown: () => {
        popup.attrs.hidden = '';
      },
    });
    popup.append(item);
    assert.equal(
      (await select(trigger, '空响应项')).reasonCode,
      'OPTION_NOT_APPLIED',
    );
  }
});

test('Sample A prepended FcSearchPower .el-cascader supports 1-level leaves, 2-level paths, branch expansion guidance without Escape, collapse-tags, already-selected guard, and policy checks', async (t) => {
  function buildFcSearchCascader({ includeRoleBranch = false } = {}) {
    const page = dom();
    const { el, body } = page;
    const input = el('input', {
      classes: 'el-input__inner',
      attrs: { readonly: '', placeholder: '请选择', 'aria-expanded': 'false' },
      value: '',
    });
    const elInput = el(
      'div',
      { classes: 'el-input el-input--default el-input--suffix' },
      el('div', { classes: 'el-input__wrapper' }, input),
    );
    const tagsRoot = el('div', { classes: 'el-cascader__tags' });
    const cascader = el(
      'div',
      { classes: 'el-cascader el-cascader--default el-tooltip__trigger' },
      elInput,
      tagsRoot,
    );
    const searchPower = el(
      'div',
      {
        classes:
          'el-input el-input-group el-input-group--prepend fc-search-power',
      },
      el('div', { classes: 'el-input-group__prepend' }, cascader),
      el(
        'div',
        { classes: 'el-input__wrapper' },
        el('input', {
          classes: 'el-input__inner',
          attrs: { placeholder: '请输入' },
        }),
      ),
    );
    const criteriaRoot = el('div', {
      classes: 'fc-search-criteria',
      style: { display: 'none' },
    });
    const searchWrap = el('div', {}, searchPower, criteriaRoot);
    body.append(searchWrap);

    const menu0List = el('ul', {
      classes: 'el-cascader-menu__list',
      attrs: { role: 'menu' },
    });
    const menu0 = el('div', { classes: 'el-cascader-menu' }, menu0List);
    const panel = el('div', { classes: 'el-cascader-panel' }, menu0);
    const popper = el(
      'div',
      {
        classes: 'el-popper is-pure is-light el-cascader__dropdown',
        attrs: { role: 'tooltip', 'aria-hidden': 'true' },
        style: { display: 'none' },
      },
      panel,
    );
    body.append(popper);

    const selected = [];
    let leafNoopClicks = 0;
    let parentCheckboxClicks = 0;
    let menu1 = null;

    const closePopper = () => {
      popper.style.display = 'none';
      popper.attrs['aria-hidden'] = 'true';
      input.attrs['aria-expanded'] = 'false';
      elInput.classes.delete('is-focus');
    };
    const openPopper = () => {
      delete popper.style.display;
      popper.attrs['aria-hidden'] = 'false';
      input.attrs['aria-expanded'] = 'true';
      elInput.classes.add('is-focus');
    };
    cascader.onClick = () => {
      if (popper.style.display === 'none') openPopper();
      else closePopper();
    };
    input.onKey = (key) => {
      if (key === 'Escape') closePopper();
    };

    const renderTags = () => {
      tagsRoot.children = [];
      if (selected.length > 0) {
        const first = selected[0];
        tagsRoot.append(
          el(
            'span',
            { classes: 'el-tag is-closable' },
            el(
              'span',
              { classes: 'el-tag__content' },
              el('span', { label: first.text }),
            ),
            el('i', { classes: 'el-tag__close', label: '×' }),
          ),
        );
        if (selected.length > 1) {
          tagsRoot.append(
            el(
              'span',
              { classes: 'el-tag' },
              el(
                'span',
                { classes: 'el-tag__content' },
                el('span', { label: `+ ${selected.length - 1}` }),
              ),
            ),
          );
        }
      }
      input.value = selected.length > 0 ? ' ' : '';
      const l2 = selected.filter((s) => s.parent);
      criteriaRoot.children = [];
      if (l2.length > 0) {
        delete criteriaRoot.style.display;
        for (const entry of l2) {
          criteriaRoot.append(
            el(
              'div',
              { classes: 'fc-search-criteria-item' },
              el('label', { label: `${entry.parent}：${entry.text}` }),
              el('i', { classes: 'fc-icon-close', label: '×' }),
            ),
          );
        }
      } else {
        criteriaRoot.style.display = 'none';
      }
    };

    const makeLeafNode = (label, parent = null) => {
      const cbInput = el('input', {
        classes: 'el-checkbox__original',
        attrs: { type: 'checkbox' },
      });
      cbInput.checked = false;
      const cbWrap = el(
        'span',
        { classes: 'el-checkbox__input', attrs: { 'aria-checked': 'false' } },
        el('span', { classes: 'el-checkbox__inner' }),
        cbInput,
      );
      const cbLabel = el('label', { classes: 'el-checkbox' }, cbWrap);
      const li = el(
        'li',
        {
          classes: 'el-cascader-node',
          attrs: {
            role: 'menuitem',
            'aria-haspopup': 'false',
            'aria-expanded': 'false',
          },
          onClick: () => {
            // Exact Element Plus 2.1.10 multiple=true: clicking <li> text is a no-op
            leafNoopClicks++;
          },
        },
        cbLabel,
        el(
          'span',
          { classes: 'el-cascader-node__label' },
          el('label', { label }),
        ),
      );
      cbLabel.onClick = () => {
        cbInput.checked = !cbInput.checked;
        if (cbInput.checked) {
          cbLabel.classes.add('is-checked');
          cbWrap.classes.add('is-checked');
          li.classes.add('is-active');
          selected.push({ text: label, parent });
        } else {
          cbLabel.classes.delete('is-checked');
          cbWrap.classes.delete('is-checked');
          li.classes.delete('is-active');
          const idx = selected.findIndex((s) => s.text === label);
          if (idx >= 0) selected.splice(idx, 1);
        }
        renderTags();
        if (!parent) closePopper();
      };
      return { li, cbLabel, cbInput };
    };

    const nodes = {};
    if (!includeRoleBranch) {
      for (const name of ['操作人', '操作IP', '审计事件']) {
        const built = makeLeafNode(name);
        nodes[name] = built;
        menu0List.append(built.li);
      }
    } else {
      const roleName = makeLeafNode('角色名称');
      nodes['角色名称'] = roleName;
      menu0List.append(roleName.li);

      const parentCb = el(
        'label',
        {
          classes: 'el-checkbox',
          onClick: () => {
            parentCheckboxClicks++;
          },
        },
        el(
          'span',
          { classes: 'el-checkbox__input', attrs: { 'aria-checked': 'false' } },
          el('span', { classes: 'el-checkbox__inner' }),
          el('input', {
            classes: 'el-checkbox__original',
            attrs: { type: 'checkbox' },
          }),
        ),
      );
      const branchLi = el(
        'li',
        {
          classes: 'el-cascader-node',
          attrs: {
            role: 'menuitem',
            'aria-haspopup': 'true',
            'aria-expanded': 'false',
          },
        },
        parentCb,
        el(
          'span',
          { classes: 'el-cascader-node__label' },
          el('label', { label: '角色类型' }),
        ),
        el('i', {
          classes: 'el-icon arrow-right el-cascader-node__postfix',
          label: '›',
        }),
      );
      branchLi.onClick = () => {
        branchLi.classes.add('in-active-path');
        branchLi.attrs['aria-expanded'] = 'true';
        if (menu1) menu1.remove();
        const menu1List = el('ul', {
          classes: 'el-cascader-menu__list',
          attrs: { role: 'menu' },
        });
        const builtin = makeLeafNode('系统内置', '角色类型');
        const custom = makeLeafNode('自定义角色', '角色类型');
        nodes['系统内置'] = builtin;
        nodes['自定义角色'] = custom;
        menu1List.append(builtin.li);
        menu1List.append(custom.li);
        menu1 = el('div', { classes: 'el-cascader-menu' }, menu1List);
        panel.append(menu1);
      };
      nodes['角色类型'] = { li: branchLi, cbLabel: parentCb };
      menu0List.append(branchLi);
    }

    return {
      ...page,
      cascader,
      input,
      tagsRoot,
      popper,
      panel,
      menu0List,
      nodes,
      getLeafNoopClicks: () => leafNoopClicks,
      getParentCheckboxClicks: () => parentCheckboxClicks,
    };
  }

  // 1. 1-level leaf clicks .el-checkbox (ignoring pre-existing decoy popper), rejects re-selecting already-checked leaf, and supports 2nd leaf via collapse-tags
  {
    const f = buildFcSearchCascader({ includeRoleBranch: false });
    const decoyLeaf = f.el(
      'li',
      {
        classes: 'el-cascader-node',
        attrs: { role: 'menuitem' },
        label: '操作人',
      },
      f.el('span', { classes: 'el-cascader-node__label', label: '操作人' }),
    );
    f.body.append(
      f.el('div', { classes: 'el-popper el-cascader__dropdown' }, decoyLeaf),
    );

    assert.deepEqual(await f.select(f.cascader, '操作人'), {
      status: 'succeeded',
    });
    assert.deepEqual(f.clicks, [f.cascader, f.nodes['操作人'].cbLabel]);
    assert.equal(f.getLeafNoopClicks(), 0);
    assert.equal(f.popper.style.display, 'none');

    // Re-selecting already-checked "操作人" refuses with OPTION_NOT_APPLIED before clicking checkbox
    f.clicks.length = 0;
    const repeat = await f.select(f.cascader, '操作人');
    assert.equal(repeat.reasonCode, 'OPTION_NOT_APPLIED');
    assert.deepEqual(f.clicks, [f.cascader]);
    assert.equal(f.nodes['操作人'].cbInput.checked, true);

    // Selecting a 2nd leaf ("操作IP") with collapse-tags ("+ 1") succeeds
    f.clicks.length = 0;
    assert.deepEqual(await f.select(f.cascader, '操作IP'), {
      status: 'succeeded',
    });
    assert.deepEqual(f.clicks, [f.cascader, f.nodes['操作IP'].cbLabel]);

    // Targeting .el-tag__close directly is refused before clicking
    f.clicks.length = 0;
    const closeBtn = f.tagsRoot.querySelector('.el-tag__close');
    assert.equal(
      (await f.select(closeBtn, '审计事件')).reasonCode,
      'SELECT_TARGET_UNSUPPORTED',
    );
    assert.deepEqual(f.clicks, []);
  }

  // 2. Branch-only "角色类型" expands level 2 WITHOUT Escape and returns child guidance; subsequent leaf "系统内置" succeeds directly
  {
    const f = buildFcSearchCascader({ includeRoleBranch: true });
    const branchRes = await f.select(f.cascader, '角色类型');
    assert.equal(branchRes.status, 'failed');
    assert.equal(branchRes.reasonCode, 'SELECT_TARGET_UNSUPPORTED');
    assert.match(branchRes.reason, /角色类型/);
    assert.match(branchRes.reason, /系统内置/);
    assert.match(branchRes.reason, /自定义角色/);
    assert.match(branchRes.reason, /角色类型 \/ 系统内置/);
    assert.match(branchRes.reason, /click/);
    assert.deepEqual(f.clicks, [f.cascader, f.nodes['角色类型'].li]);
    assert.equal(f.getParentCheckboxClicks(), 0);
    assert.deepEqual(
      f.presses,
      [],
      'expanded branch must NOT be dismissed with Escape',
    );
    assert.notEqual(f.popper.style.display, 'none');

    // Immediately selecting the already-expanded level-2 leaf "系统内置" succeeds without toggling opener
    f.clicks.length = 0;
    assert.deepEqual(await f.select(f.cascader, '系统内置'), {
      status: 'succeeded',
    });
    assert.deepEqual(f.clicks, [f.nodes['系统内置'].cbLabel]);
    assert.equal(f.getParentCheckboxClicks(), 0);
  }

  // 3. Full path "角色类型 / 系统内置" (and compact "角色类型/自定义角色") expands branch and checks level-2 checkbox
  for (const [pathValue, leafKey] of [
    ['角色类型 / 系统内置', '系统内置'],
    ['角色类型/自定义角色', '自定义角色'],
  ]) {
    const f = buildFcSearchCascader({ includeRoleBranch: true });
    assert.deepEqual(await f.select(f.cascader, pathValue), {
      status: 'succeeded',
    });
    assert.deepEqual(f.clicks, [
      f.cascader,
      f.nodes['角色类型'].li,
      f.nodes[leafKey].cbLabel,
    ]);
    assert.equal(f.getParentCheckboxClicks(), 0);
    assert.equal(f.getLeafNoopClicks(), 0);
  }

  // 4. Missing option on closed cascader-search returns OPTION_NOT_FOUND and dismisses with Escape
  {
    noWait(t);
    const f = buildFcSearchCascader({ includeRoleBranch: false });
    const res = await f.select(f.cascader, '不存在的筛选项');
    assert.equal(res.reasonCode, 'OPTION_NOT_FOUND');
    assert.deepEqual(f.presses, [[f.input, 'Escape']]);
    assert.equal(f.popper.style.display, 'none');
  }

  // 5. Malicious nested submit button inside .el-cascader-node is blocked with POLICY_DENIED
  {
    const f = buildFcSearchCascader({ includeRoleBranch: false });
    const dangerousCb = f.el(
      'label',
      { classes: 'el-checkbox' },
      f.el(
        'span',
        { classes: 'el-checkbox__input' },
        f.el('input', {
          classes: 'el-checkbox__original',
          attrs: { type: 'checkbox' },
        }),
      ),
    );
    const dangerousLi = f.el(
      'li',
      { classes: 'el-cascader-node', attrs: { role: 'menuitem' } },
      dangerousCb,
      f.el('span', { classes: 'el-cascader-node__label', label: '危险项' }),
      f.el('button', { label: '提交' }),
    );
    f.menu0List.append(dangerousLi);
    const res = await f.select(f.cascader, '危险项');
    assert.equal(res.status, 'denied');
    assert.equal(res.reasonCode, 'POLICY_DENIED');
    assert.deepEqual(f.clicks, [f.cascader]);
  }
});

test('standalone [role="menuitem"], .el-cascader-node, .ant-cascader, and .el-tree-select are refused pre-dispatch with click guidance', async () => {
  const { el, body, select, clicks } = dom();
  const menuItem = el('li', { attrs: { role: 'menuitem' }, label: '操作人' });
  const menuRadio = el('li', {
    attrs: { role: 'menuitemradio' },
    label: '拓扑视图',
  });
  const casNode = el('li', {
    classes: 'el-cascader-node',
    label: '系统内置',
  });
  const antCas = el(
    'div',
    { classes: 'ant-cascader ant-select' },
    el('div', { classes: 'ant-select-selector', label: '请选择' }),
  );
  const treeSelect = el(
    'div',
    { classes: 'el-tree-select el-select' },
    el('div', { classes: 'el-select__wrapper', label: '请选择部门' }),
  );
  body.append(
    el('ul', { attrs: { role: 'menu' } }, menuItem, menuRadio, casNode),
  );
  body.append(antCas);
  body.append(treeSelect);

  for (const [target, pattern] of [
    [menuItem, /选项.*click|click/],
    [menuRadio, /选项.*click|click/],
    [casNode, /选项.*click|click/],
    [antCas, /ant-cascader/],
    [treeSelect, /el-tree-select/],
  ]) {
    const res = await select(target, '测试');
    assert.equal(res.status, 'failed');
    assert.equal(res.reasonCode, 'SELECT_TARGET_UNSUPPORTED');
    assert.match(res.reason, pattern);
    assert.match(res.reason, /click/);
  }
  assert.deepEqual(clicks, []);
});

test('generic combobox only accepts [role="menuitem"] / [role="menuitemradio"] from strictly proven-owned popups without standard options and never grabs persistent navigation menus', async (t) => {
  // 1. aria-haspopup="listbox" lazily mounting body [role="menu"] succeeds while ignoring persistent nav menu and body menu decoys
  {
    const { el, body, select, clicks } = dom();
    let navClicks = 0;
    let bodyDecoyClicks = 0;
    const navMenu = el(
      'nav',
      {},
      el(
        'ul',
        { attrs: { role: 'menu' } },
        el('li', {
          attrs: { role: 'menuitem' },
          label: '卡片视图',
          onClick: () => {
            navClicks++;
          },
        }),
      ),
    );
    const bodyDecoyMenu = el(
      'ul',
      { attrs: { role: 'menu' } },
      el('li', {
        attrs: { role: 'menuitem' },
        label: '卡片视图',
        onClick: () => {
          bodyDecoyClicks++;
        },
      }),
    );
    const trigger = el('button', {
      attrs: {
        type: 'button',
        'aria-haspopup': 'listbox',
        'aria-expanded': 'false',
      },
      label: '列表视图',
    });
    let cardItem = null;
    let topoItem = null;
    let popupMenu = null;
    trigger.onClick = () => {
      cardItem = el('li', {
        attrs: { role: 'menuitem' },
        label: '卡片视图',
        onClick: () => {
          trigger.label = '卡片视图';
          trigger.attrs['aria-expanded'] = 'false';
          popupMenu.remove();
        },
      });
      topoItem = el('li', {
        attrs: { role: 'menuitemradio' },
        label: '拓扑视图',
        onClick: () => {
          trigger.label = '拓扑视图';
          trigger.attrs['aria-expanded'] = 'false';
          popupMenu.remove();
        },
      });
      popupMenu = el('ul', { attrs: { role: 'menu' } }, cardItem, topoItem);
      body.append(popupMenu);
      trigger.attrs['aria-expanded'] = 'true';
    };
    body.append(navMenu);
    body.append(bodyDecoyMenu);
    body.append(trigger);

    assert.deepEqual(await select(trigger, '卡片视图'), {
      status: 'succeeded',
    });
    assert.deepEqual(clicks, [trigger, cardItem]);
    assert.equal(navClicks, 0);
    assert.equal(bodyDecoyClicks, 0);

    clicks.length = 0;
    assert.deepEqual(await select(trigger, '拓扑视图'), {
      status: 'succeeded',
    });
    assert.deepEqual(clicks, [trigger, topoItem]);
  }

  // 2. Clicking a combobox that opens no popup NEVER grabs a pre-existing visible [role="menu"]
  {
    noWait(t);
    const { el, body, select, clicks } = dom();
    let navClicks = 0;
    const navMenu = el(
      'nav',
      {},
      el(
        'ul',
        { attrs: { role: 'menu' } },
        el('li', {
          attrs: { role: 'menuitem' },
          label: '设置',
          onClick: () => {
            navClicks++;
          },
        }),
      ),
    );
    const trigger = el('button', {
      attrs: {
        type: 'button',
        'aria-haspopup': 'listbox',
        'aria-expanded': 'false',
      },
      label: '默认',
    });
    body.append(navMenu);
    body.append(trigger);
    assert.equal(
      (await select(trigger, '设置')).reasonCode,
      'OPTION_NOT_FOUND',
    );
    assert.deepEqual(clicks, [trigger]);
    assert.equal(navClicks, 0);
  }

  // 3. Unlinked already-open combobox (aria-expanded="true") does NOT grab a pre-existing global [role="menu"]
  {
    noWait(t);
    const { el, body, select, clicks } = dom();
    const globalMenu = el(
      'ul',
      { attrs: { role: 'menu' } },
      el('li', { attrs: { role: 'menuitem' }, label: '全局项' }),
    );
    const trigger = el('button', {
      attrs: {
        type: 'button',
        'aria-haspopup': 'listbox',
        'aria-expanded': 'true',
      },
      label: '原值',
    });
    body.append(globalMenu);
    body.append(trigger);
    assert.equal(
      (await select(trigger, '全局项')).reasonCode,
      'OPTION_NOT_FOUND',
    );
    assert.deepEqual(clicks, []);
  }

  // 4. aria-controls-linked [role="menu"] IS strictly owned even when already open
  {
    const { el, body, select, clicks } = dom();
    const trigger = el('button', {
      attrs: {
        type: 'button',
        role: 'combobox',
        'aria-controls': 'owned-menu',
        'aria-expanded': 'true',
      },
      label: '原值',
    });
    const item = el('li', {
      attrs: { role: 'menuitem' },
      label: '新值',
      onClick: () => {
        trigger.label = '新值';
      },
    });
    body.append(trigger);
    body.append(el('ul', { attrs: { id: 'owned-menu', role: 'menu' } }, item));
    assert.deepEqual(await select(trigger, '新值'), { status: 'succeeded' });
    assert.deepEqual(clicks, [item]);
  }

  // 5. Proven-owned popup that ALSO has standard [role="option"] does NOT match [role="menuitem"]
  {
    noWait(t);
    const { el, body, select, clicks } = dom();
    const trigger = el('button', {
      attrs: {
        type: 'button',
        role: 'combobox',
        'aria-controls': 'mixed-list',
        'aria-expanded': 'true',
      },
      label: '原值',
    });
    body.append(trigger);
    body.append(
      el(
        'div',
        { attrs: { id: 'mixed-list', role: 'listbox' } },
        el('div', { attrs: { role: 'option' }, label: '标准项' }),
        el('div', { attrs: { role: 'menuitem' }, label: '菜单项' }),
      ),
    );
    assert.equal(
      (await select(trigger, '菜单项')).reasonCode,
      'OPTION_NOT_FOUND',
    );
    assert.deepEqual(clicks, []);
  }

  // 6. Proven-owned [role="menuitem"] that does not change displayValue() fails with OPTION_NOT_APPLIED
  {
    noWait(t);
    const { el, body, select, clicks } = dom();
    const trigger = el('button', {
      attrs: {
        type: 'button',
        'aria-haspopup': 'listbox',
        'aria-expanded': 'false',
      },
      label: '列表视图',
    });
    let noopItem = null;
    trigger.onClick = () => {
      noopItem = el('li', {
        attrs: { role: 'menuitem' },
        label: '无回显项',
      });
      body.append(el('ul', { attrs: { role: 'menu' } }, noopItem));
      trigger.attrs['aria-expanded'] = 'true';
    };
    body.append(trigger);
    assert.equal(
      (await select(trigger, '无回显项')).reasonCode,
      'OPTION_NOT_APPLIED',
    );
    assert.deepEqual(clicks, [trigger, noopItem]);
  }

  // 7. Element combobox whose proven-owned dropdown has only [role="menuitem"] rows succeeds on displayValue change
  {
    const { el, trigger, popup, select, clicks } = elementFixture();
    const item = el('li', {
      attrs: { role: 'menuitem' },
      label: '审计视图',
      onClick: () => {
        trigger.value = '审计视图';
        popup.attrs.hidden = '';
      },
    });
    popup.append(item);
    assert.deepEqual(await select(trigger, '审计视图'), {
      status: 'succeeded',
    });
    assert.deepEqual(clicks, [trigger, item]);
  }
});
