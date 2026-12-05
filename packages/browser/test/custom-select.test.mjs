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
  return { el, body, select, clicks, grants, fire };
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

test('unsupported Element Plus layout is rejected before changing selection', async () => {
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
