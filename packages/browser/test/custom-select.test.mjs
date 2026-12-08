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
    this.children = [];
    this.parentElement = null;
    for (const child of children) this.append(child);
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
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup'])
        fire(type, target);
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
  return { el, body, select, clicks, grants, fire, presses };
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
