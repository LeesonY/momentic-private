import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { validateContract } from '@localqa/contracts';
import {
  extractFrameIconHints,
  extractIconHintsInPage,
  isNamelessInteractiveControl,
  sanitizeIconHint,
} from '../dist/index.js';
import { scrubSnapshotNodeCaptions } from '../dist/snapshot.js';

class Element {
  constructor(tag, attrs = {}, text = '') {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attrs = new Map(Object.entries(attrs));
    this.childNodes = [];
    this.parentElement = null;
    this.ownerDocument = null;
    this.text = text;
  }
  getAttribute(key) {
    return this.attrs.get(key) ?? null;
  }
  append(child) {
    child.parentElement = this;
    child.ownerDocument = this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }
  get id() {
    return this.getAttribute('id') ?? '';
  }
  get textContent() {
    return (
      this.childNodes.map((child) => child.textContent).join('') || this.text
    );
  }
  getRootNode() {
    return this.ownerDocument;
  }
  matches(selector) {
    return selector.split(',').some((item) => {
      const rule = item.trim();
      if (rule === '*') return true;
      if (rule.startsWith('[data-sensitive='))
        return this.getAttribute('data-sensitive') === 'true';
      if (rule.startsWith('input[type="password"'))
        return (
          this.tagName === 'INPUT' && this.getAttribute('type') === 'password'
        );
      if (rule.startsWith('input[type="hidden"'))
        return (
          this.tagName === 'INPUT' && this.getAttribute('type') === 'hidden'
        );
      if (rule.startsWith('[autocomplete='))
        return ['current-password', 'new-password'].includes(
          this.getAttribute('autocomplete'),
        );
      const tag = rule.split(/[.#[]/u)[0];
      if (tag && tag !== '*' && this.tagName.toLowerCase() !== tag)
        return false;
      const cls = /\.([\w-]+)/u.exec(rule)?.[1];
      if (
        cls &&
        !(this.getAttribute('class') ?? '').split(/\s+/u).includes(cls)
      )
        return false;
      const role = /\[role="([^"]+)"\]/u.exec(rule)?.[1];
      if (role && this.getAttribute('role') !== role) return false;
      if (/\[id\]/u.test(rule) && this.getAttribute('id') === null)
        return false;
      return true;
    });
  }
  closest(selector) {
    const visit = (current) =>
      current
        ? current.matches(selector)
          ? current
          : visit(current.parentElement)
        : null;
    return visit(this);
  }
  contains(other) {
    const visit = (current) =>
      current ? current === this || visit(current.parentElement) : false;
    return visit(other);
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector) {
    const found = [];
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType !== 1) continue;
        if (child.matches(selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
}
class Document extends Element {
  constructor() {
    super('document');
    this.ownerDocument = this;
  }
  getElementById(id) {
    return (
      this.querySelectorAll('*').find((element) => element.id === id) ?? null
    );
  }
}
const makeElement = (tag, attrs, text) => new Element(tag, attrs, text);
function attachTooltip(element, content, { parent = null, title } = {}) {
  const props = {
    content,
    ...(title === undefined ? {} : { title }),
    placement: 'top',
  };
  const instance = {
    type: { name: 'ElTooltip' },
    vnode: { props },
    props: { ...props, disabled: false },
    subTree: { el: element },
    parent,
  };
  Object.defineProperty(element, '__vueParentComponent', {
    value: instance,
    configurable: true,
  });
  return instance;
}
function readHint(doc, id) {
  return extractIconHintsInPage(
    { byNodeId: new Map([[id, doc.getElementById(id)]]) },
    [id],
  )[id];
}
const buttonNode = (patch = {}) => ({
  nodeId: 'button_56',
  frameId: 'main',
  role: 'button',
  name: 'button_56',
  text: '',
  visible: true,
  enabled: true,
  bounds: { left: 0, top: 0, width: 32, height: 32 },
  ...patch,
});

test('VM-isolated Main-World extractor returns component props and icon tokens without DOM mutation', () => {
  const doc = new Document();
  const toolbar = doc.append(makeElement('div', { role: 'toolbar' }));
  const first = toolbar.append(
    makeElement('button', { id: 'import', class: 'el-tooltip__trigger' }),
  );
  const second = toolbar.append(
    makeElement('button', { id: 'config', class: 'el-tooltip__trigger' }),
  );
  const icon = toolbar.append(makeElement('button', { id: 'icon' }));
  attachTooltip(first, '已知资产导入');
  const outer = attachTooltip(second, '字段显示设置');
  Object.defineProperty(second, '__vueParentComponent', {
    value: {
      type: { name: 'ElTooltip' },
      vnode: { props: { content: '' } },
      props: { content: '', disabled: false },
      subTree: { el: null },
      parent: outer,
    },
    configurable: true,
  });
  icon.append(makeElement('i', { class: 'fc-icon-download' }));
  const mainWorldFunction = vm.runInNewContext(
    `(${extractIconHintsInPage.toString()})`,
  );
  const observed = mainWorldFunction(
    {
      byNodeId: new Map([
        ['import', first],
        ['config', second],
        ['icon', icon],
      ]),
    },
    ['import', 'config', 'icon'],
  );
  assert.deepEqual(JSON.parse(JSON.stringify(observed)), {
    import: { text: '已知资产导入', source: 'component' },
    config: { text: '字段显示设置', source: 'component' },
    icon: { text: 'download', source: 'icon-token' },
  });
  assert.equal(toolbar.querySelectorAll('button').length, 3);
});

test('ARIA descriptions and Element Plus empty-anchor poppers are safe and scoped', () => {
  const doc = new Document();
  doc.append(
    makeElement('button', { id: 'described', 'aria-describedby': 'tip' }),
  );
  doc.append(makeElement('span', { id: 'tip' }, '漏洞结果导入'));
  assert.deepEqual(readHint(doc, 'described'), {
    text: '漏洞结果导入',
    source: 'aria',
  });
  doc.append(
    makeElement('button', { id: 'details', 'aria-details': 'detail' }),
  );
  doc.append(makeElement('div', { id: 'detail' }, '漏洞导出'));
  assert.deepEqual(readHint(doc, 'details'), {
    text: '漏洞导出',
    source: 'aria',
  });
  doc.append(
    makeElement('button', { id: 'ep', 'aria-describedby': 'hidden-anchor' }),
  );
  const popper = doc.append(
    makeElement('div', { class: 'el-popper', id: 'pop' }),
  );
  popper.append(makeElement('span', {}, '字段显示设置'));
  popper.append(
    makeElement('span', { role: 'tooltip', id: 'hidden-anchor' }, ''),
  );
  assert.deepEqual(readHint(doc, 'ep'), {
    text: '字段显示设置',
    source: 'aria',
  });
});

test('ambiguous shared containers and private surfaces do not leak a hint', () => {
  const doc = new Document();
  const shared = doc.append(makeElement('div', { class: 'el-popper' }));
  shared.append(makeElement('span', {}, '不归属'));
  shared.append(makeElement('span', { id: 'a', role: 'tooltip' }, ''));
  shared.append(makeElement('span', { id: 'b', role: 'tooltip' }, ''));
  doc.append(makeElement('button', { id: 'one', 'aria-describedby': 'a' }));
  doc.append(makeElement('button', { id: 'two', 'aria-describedby': 'b' }));
  assert.equal(readHint(doc, 'one'), undefined);
  assert.equal(readHint(doc, 'two'), undefined);

  const multipleAnchorPopper = doc.append(
    makeElement('div', { class: 'el-popper', id: 'many' }),
  );
  multipleAnchorPopper.append(
    makeElement('div', { id: 'many-a', role: 'tooltip' }, ''),
  );
  multipleAnchorPopper.append(
    makeElement('div', { id: 'many-b', role: 'tooltip' }, ''),
  );
  multipleAnchorPopper.append(makeElement('span', {}, '不确定归属'));
  doc.append(
    makeElement('button', {
      id: 'many-control-a',
      'aria-describedby': 'many-a',
    }),
  );
  doc.append(
    makeElement('button', {
      id: 'many-control-b',
      'aria-describedby': 'many-b',
    }),
  );
  assert.equal(readHint(doc, 'many-control-a'), undefined);
  assert.equal(readHint(doc, 'many-control-b'), undefined);

  const secretHost = doc.append(
    makeElement('div', { 'data-sensitive': 'true' }),
  );
  secretHost.append(
    makeElement('button', { id: 'secret', 'aria-describedby': 'secret-tip' }),
  );
  doc.append(makeElement('div', { id: 'secret-tip' }, '敏感账号设置'));
  assert.equal(readHint(doc, 'secret'), undefined);
});

test('Vue tooltip Comment/Fragment hosts are accepted only when not shared across candidates', () => {
  const doc = new Document();
  const first = doc.append(makeElement('button', { id: 'fragment-first' }));
  const second = doc.append(makeElement('button', { id: 'fragment-second' }));
  const sharedTooltip = {
    type: { name: 'ElTooltip' },
    vnode: { props: { content: '共享提示' } },
    props: { content: '共享提示', disabled: false },
    subTree: { el: { nodeType: 8 } },
    parent: null,
  };
  Object.defineProperty(first, '__vueParentComponent', {
    value: sharedTooltip,
  });
  Object.defineProperty(second, '__vueParentComponent', {
    value: sharedTooltip,
  });
  assert.deepEqual(
    extractIconHintsInPage(
      {
        byNodeId: new Map([
          ['fragment-first', first],
          ['fragment-second', second],
        ]),
      },
      ['fragment-first', 'fragment-second'],
    ),
    {},
  );

  const isolatedDoc = new Document();
  const isolated = isolatedDoc.append(
    makeElement('button', { id: 'fragment-isolated' }),
  );
  attachTooltip(isolated, '首次悬停前的中文提示');
  Object.defineProperty(isolated.__vueParentComponent, 'subTree', {
    value: { el: { nodeType: 8 } },
  });
  assert.deepEqual(readHint(isolatedDoc, 'fragment-isolated'), {
    text: '首次悬停前的中文提示',
    source: 'component',
  });
});

test('Vue 2 title prop is read without invoking accessors', () => {
  const doc = new Document();
  const button = doc.append(
    makeElement('button', { id: 'vue2', class: 'el-tooltip__trigger' }),
  );
  Object.defineProperty(button, '__vue__', {
    value: {
      $options: { name: 'LegacyTooltip', propsData: { title: '漏洞导出' } },
      $props: {},
      $parent: null,
    },
  });
  assert.deepEqual(readHint(doc, 'vue2'), {
    text: '漏洞导出',
    source: 'component',
  });
});

test('nameless filters and icon token hints never replace accessible names', () => {
  assert.equal(isNamelessInteractiveControl(buttonNode()), true);
  assert.equal(
    isNamelessInteractiveControl(buttonNode({ text: '批量删除' })),
    false,
  );
  assert.equal(
    isNamelessInteractiveControl(buttonNode({ name: '删除' })),
    false,
  );
  assert.equal(
    isNamelessInteractiveControl(buttonNode({ sensitive: true })),
    false,
  );
  const doc = new Document();
  const button = doc.append(makeElement('button', { id: 'icon' }));
  button.append(makeElement('i', { class: 'fc-icon-tubiao' }));
  const hint = sanitizeIconHint(readHint(doc, 'icon'));
  assert.deepEqual(hint, { text: 'tubiao', source: 'icon-token' });
  assert.equal(buttonNode({ iconHint: hint }).name, 'button_56');
  assert.equal(
    sanitizeIconHint({ text: '\uE6C1', source: 'icon-token' }),
    undefined,
  );
});

test('credential redaction precedes code-point truncation and private auth hides filled targets', () => {
  const secret = 'fixture-api-secret-123';
  const hint = sanitizeIconHint(
    {
      text: `导入；账号 token: ${secret} ${'后'.repeat(150)}`,
      source: 'component',
    },
    (value) => value.replaceAll(secret, '[redacted]'),
  );
  assert.ok(hint);
  assert.doesNotMatch(hint.text, /fixture-api-secret-123/u);
  assert.equal(Array.from(hint.text).length <= 120, true);
  const original = buttonNode({ iconHint: hint });
  assert.equal(validateContract('SnapshotNode', original).success, true);
  const cleaned = scrubSnapshotNodeCaptions(original, (value) =>
    value.replaceAll(secret, '[redacted]'),
  );
  assert.equal(cleaned.name, original.name);
  assert.ok(cleaned.iconHint);
  const hidden = scrubSnapshotNodeCaptions(original, (value) => value, true);
  assert.equal(Object.hasOwn(hidden, 'iconHint'), false);
  assert.equal(validateContract('SnapshotNode', hidden).success, true);
});

test('candidate extraction uses Frame evaluate so the browser helper runs in the Main World', async () => {
  const doc = new Document();
  const button = doc.append(
    makeElement('button', { id: 'b', 'aria-describedby': 'tip' }),
  );
  doc.append(makeElement('span', { id: 'tip' }, '已知资产导入'));
  let mainWorld = false;
  const registry = {
    evaluateHandle: async (_fn, ids) => ({
      getProperties: async () =>
        new Map(
          ids.map((id, index) => [
            String(index),
            {
              asElement: () => doc.getElementById(id),
              dispose: async () => {},
            },
          ]),
        ),
      dispose: async () => {},
    }),
  };
  const frame = {
    evaluate: async (fn, arg) => {
      mainWorld = true;
      return fn(arg);
    },
  };
  assert.deepEqual(
    await extractFrameIconHints(frame, registry, ['b']),
    new Map([['b', { text: '已知资产导入', source: 'aria' }]]),
  );
  assert.equal(mainWorld, true);
  assert.ok(button);
});

test('non-tooltip aria-describedby (el-popover / role=dialog / plain panel) never preempts componentHints or leaks popover content', () => {
  const doc = new Document();
  const toolbar = doc.append(makeElement('div', { role: 'toolbar' }));

  // 1. Button wrapped in outer ElTooltip ("字段显示设置") + inner persistent ElPopover (role="dialog").
  const dualDialogBtn = toolbar.append(
    makeElement('button', {
      id: 'col-setting-dialog',
      class: 'el-button el-tooltip__trigger',
      'aria-describedby': 'popover-cols-dialog',
    }),
  );
  attachTooltip(dualDialogBtn, '字段显示设置');
  const dialogPopover = doc.append(
    makeElement(
      'div',
      {
        id: 'popover-cols-dialog',
        class: 'el-popper el-popover',
        role: 'dialog',
      },
      '列设置 资产名称 IP地址 所属部门 确定 重置',
    ),
  );
  dialogPopover.append(makeElement('button', {}, '确定'));

  // 2. Legacy Element Plus ElPopover that still carries role="tooltip" alongside .el-popover.
  const dualLegacyBtn = toolbar.append(
    makeElement('button', {
      id: 'col-setting-legacy',
      class: 'el-button el-tooltip__trigger',
      'aria-describedby': 'popover-cols-legacy',
    }),
  );
  attachTooltip(dualLegacyBtn, '字段显示设置');
  doc.append(
    makeElement(
      'div',
      {
        id: 'popover-cols-legacy',
        class: 'el-popper el-popover',
        role: 'tooltip',
      },
      '列设置 漏洞等级 发现时间 处置状态',
    ),
  );

  // 3. Standalone button with non-tooltip aria-describedby and no ElTooltip must not absorb panel prose.
  const plainPopoverBtn = toolbar.append(
    makeElement('button', {
      id: 'plain-popover-btn',
      'aria-describedby': 'plain-panel',
    }),
  );
  doc.append(
    makeElement(
      'div',
      { id: 'plain-panel', role: 'dialog' },
      '大段筛选面板表单内容',
    ),
  );

  const hints = extractIconHintsInPage(
    {
      byNodeId: new Map([
        ['col-setting-dialog', dualDialogBtn],
        ['col-setting-legacy', dualLegacyBtn],
        ['plain-popover-btn', plainPopoverBtn],
      ]),
    },
    ['col-setting-dialog', 'col-setting-legacy', 'plain-popover-btn'],
  );
  assert.deepEqual(hints, {
    'col-setting-dialog': { text: '字段显示设置', source: 'component' },
    'col-setting-legacy': { text: '字段显示设置', source: 'component' },
  });
});

test('nameless pagination btn-prev and btn-next buttons emit contract-valid component hints', () => {
  const doc = new Document();
  const pager = doc.append(makeElement('div', { class: 'el-pagination' }));
  const prev = pager.append(
    makeElement('button', { id: 'p-prev', class: 'btn-prev', type: 'button' }),
  );
  prev
    .append(makeElement('i', { class: 'el-icon' }))
    .append(makeElement('svg'));
  const next = pager.append(
    makeElement('button', { id: 'p-next', class: 'btn-next', type: 'button' }),
  );
  next
    .append(makeElement('i', { class: 'el-icon' }))
    .append(makeElement('svg'));

  const hints = extractIconHintsInPage(
    {
      byNodeId: new Map([
        ['prev', prev],
        ['next', next],
      ]),
    },
    ['prev', 'next'],
  );
  const prevHint = sanitizeIconHint(hints.prev);
  const nextHint = sanitizeIconHint(hints.next);
  assert.deepEqual(prevHint, { text: '上一页', source: 'component' });
  assert.deepEqual(nextHint, { text: '下一页', source: 'component' });
  assert.equal(
    validateContract('SnapshotNode', buttonNode({ iconHint: prevHint }))
      .success,
    true,
  );
  assert.equal(
    validateContract('SnapshotNode', buttonNode({ iconHint: nextHint }))
      .success,
    true,
  );
  assert.equal(
    isNamelessInteractiveControl(buttonNode({ text: '上一页' })),
    false,
  );
});

test('a plain description must be short and hold no options or panel to count as a purpose', () => {
  const doc = new Document();
  doc.append(
    makeElement('button', { id: 'short', 'aria-describedby': 'short-desc' }),
  );
  doc.append(makeElement('span', { id: 'short-desc' }, '删除该行'));
  doc.append(
    makeElement('button', { id: 'long', 'aria-describedby': 'long-desc' }),
  );
  doc.append(
    makeElement('div', { id: 'long-desc' }, '大段说明文字'.repeat(30)),
  );
  doc.append(
    makeElement('button', { id: 'listy', 'aria-describedby': 'listy-desc' }),
  );
  const listy = doc.append(makeElement('div', { id: 'listy-desc' }));
  listy.append(makeElement('div', { role: 'listbox' }, '选项一 选项二'));
  // A real tooltip may be longer; it is clipped to the contract length.
  doc.append(
    makeElement('button', {
      id: 'tip-long',
      'aria-describedby': 'tip-long-desc',
    }),
  );
  doc.append(
    makeElement(
      'div',
      { id: 'tip-long-desc', role: 'tooltip' },
      '较长的提示文字'.repeat(30),
    ),
  );
  const hints = extractIconHintsInPage(
    {
      byNodeId: new Map(
        ['short', 'long', 'listy', 'tip-long'].map((id) => [
          id,
          doc.getElementById(id),
        ]),
      ),
    },
    ['short', 'long', 'listy', 'tip-long'],
  );
  assert.deepEqual(hints.short, { text: '删除该行', source: 'aria' });
  assert.equal(hints.long, undefined);
  assert.equal(hints.listy, undefined);
  const tip = sanitizeIconHint(hints['tip-long']);
  assert.equal(tip.source, 'aria');
  assert.ok(Array.from(tip.text).length <= 120);
});
