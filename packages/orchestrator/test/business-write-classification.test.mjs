import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { captureBrowserSnapshot } from '@localqa/browser';
import { parseContract, validateContract } from '@localqa/contracts';
import { hashPayload } from '@localqa/storage';
import {
  classifyBusinessWrite,
  evaluateTargetGrant,
  mutationIntent,
} from '../dist/action-grant.js';

const otherFrame = 'frame-1-editor';
const displayUrl = 'https://fixture.test/orders';
const node = (label, overrides = {}) => ({
  nodeId: 'action',
  frameId: 'main',
  role: 'button',
  inputType: 'submit', // The default for many ordinary HTML buttons.
  name: label,
  text: label,
  visible: true,
  enabled: true,
  bounds: { left: 0, top: 0, width: 100, height: 30 },
  ...overrides,
});
const snapshot = (...nodes) =>
  parseContract('BrowserSnapshot', {
    snapshotId: '00000000-0000-4000-8000-000000000001',
    pageId: '00000000-0000-4000-8000-000000000002',
    frameIds: ['main', otherFrame],
    displayUrl,
    title: 'Orders',
    responseStatus: 200,
    capturedAt: '2026-10-01T00:00:00.000Z',
    stateVersion: 1,
    viewport: { width: 800, height: 600 },
    nodes,
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  });
const target = (owned, overrides = {}) => ({
  snapshotId: owned.snapshotId,
  pageId: owned.pageId,
  nodeId: 'action',
  ...overrides,
});
const click = (owned, overrides) => ({
  name: 'click',
  args: { target: target(owned, overrides) },
});
const press = (owned, key = 'Enter', overrides) => ({
  name: 'press',
  args: { target: target(owned, overrides), key },
});

test('click classifies clear actions from recorded control labels into bounded kinds', () => {
  for (const [label, kind, overrides] of [
    ['提交订单', 'submit'],
    ['Save changes', 'save', { inputType: 'button' }],
    ['保存记录', 'save'],
    ['保存并返回列表', 'save'],
    ['Create account', 'create'],
    ['新增记录', 'create'],
    ['Remove user', 'delete', { role: 'link', inputType: undefined }],
    ['删除菜单', 'delete', { inputType: 'button' }],
    ['删除历史记录', 'delete', { inputType: 'button' }],
    ['Delete history', 'delete', { inputType: 'button' }],
    ['Delete menu', 'delete', { inputType: 'button' }],
    ['提交查询结果', 'submit', { inputType: 'button' }],
    ['Submit search results', 'submit', { inputType: 'button' }],
    ['Create menu', 'create', { inputType: 'button' }],
    ['删除详情', 'delete', { inputType: 'button' }],
    ['确认删除记录', 'delete'],
    ['确认', 'confirm'],
    ['Send message', 'send', { text: '' }],
    ['停用账号', 'update'],
    ['Publish changes', 'update'],
  ]) {
    const owned = snapshot(node(label, overrides));
    assert.equal(classifyBusinessWrite(click(owned), owned), kind, label);
  }
});

test('default-submit navigation, queries, and embedded mutation words are not writes', () => {
  for (const [label, overrides] of [
    ['查看保存记录'],
    ['查看删除历史记录'],
    ['View delete history'],
    ['保存记录列表'],
    ['发布历史记录'],
    ['发布历史记录 3', { name: '发布历史记录' }],
    ['发布历史记录3'],
    ['Publish history (3)'],
    ['保存记录详情'],
    ['Save History'],
    ['提交查询'],
    ['Submit search'],
    ['查询'],
    ['执行查询'],
    ['查询订单'],
    ['Search orders'],
    ['重置筛选'],
    ['Reset all filters'],
    ['重置', { inputType: 'reset' }],
    ['More actions'],
    ['授权管理', { role: 'link' }],
    ['详情'],
    ['查看详情'],
    ['Next page'],
    ['下一页'],
    ['Continue'],
    ['保存', { role: 'tab', isDangerousMutation: false }],
    ['启用通知', { role: 'switch' }],
    ['Saved history', { inputType: 'button' }],
    ['Submitter', { inputType: 'button' }],
    ['Create', { role: 'menu' }],
    ['Delete', { role: 'statictext', inputType: undefined }],
    ['Delete', { text: '查看详情' }], // name could be a test ID
  ]) {
    const owned = snapshot(node(label, overrides));
    assert.equal(classifyBusinessWrite(click(owned), owned), null, label);
  }
});

test('presentation spacing and separators preserve the action verb and object', () => {
  for (const [label, kind] of [
    ['确 定', 'confirm'],
    ['保 存', 'save'],
    ['保　存 并 返 回 列 表', 'save'],
    ['Save&Close', 'save'],
    ['Save & Close', 'save'],
    ['Confirm: delete order', 'delete'],
    ['确 定：删 除 历 史 记 录', 'delete'],
  ]) {
    const owned = snapshot(node(label, { inputType: 'button' }));
    assert.equal(classifyBusinessWrite(click(owned), owned), kind, label);
  }
});

test('only a usable accessible name can supply an absent or decorative caption', () => {
  for (const [label, overrides, kind] of [
    ['✓', { name: 'Save' }, 'save'],
    ['✓', { name: 'Delete history' }, 'delete'],
    ['✓', { name: 'Search orders' }, null],
    ['✓', { name: 'Save', nodeId: 'testid_Save' }, null],
    [
      '✓',
      {
        name: 'Delete',
        nodeId: 'testid_Delete',
        isDangerousMutation: true,
        inputType: 'submit',
      },
      'submit',
    ],
    ['', { name: 'Delete', nodeId: 'testid_Delete' }, null],
    ['查看详情', { name: 'Delete', nodeId: 'testid_Delete' }, null],
    ['Submit search results', { name: 'Search' }, 'submit'],
    ['删除历史记录 3', { name: '历史记录' }, 'delete'],
    ['3', { name: 'Save' }, null],
  ]) {
    const control = node(label, { inputType: 'button', ...overrides });
    const owned = snapshot(control);
    assert.equal(
      classifyBusinessWrite(click(owned, { nodeId: control.nodeId }), owned),
      kind,
      JSON.stringify(control),
    );
  }
});

test('click needs the exact snapshot, page and an unambiguous operable node in the frame', () => {
  const write = node('Save');
  const owned = snapshot(write, node('Delete', { frameId: otherFrame }));
  assert.equal(classifyBusinessWrite(click(owned), owned), 'save');
  assert.equal(
    classifyBusinessWrite(click(owned, { frameId: otherFrame }), owned),
    'delete',
  );
  for (const override of [
    { pageId: owned.snapshotId },
    { snapshotId: owned.pageId },
    { frameId: 'frame-2-other' },
    { nodeId: 'not-owned' },
  ])
    assert.equal(classifyBusinessWrite(click(owned, override), owned), null);
  for (const invalid of [
    undefined,
    null,
    snapshot({ ...write, visible: false, isDangerousMutation: true }),
    snapshot({ ...write, enabled: false, isDangerousMutation: true }),
    snapshot({ ...write, inputType: 'hidden' }),
    snapshot({ ...write, role: 'hidden' }),
    snapshot({ ...write, sensitive: true, isDangerousMutation: true }),
    snapshot(write, node('查看详情')),
  ])
    assert.equal(classifyBusinessWrite(click(owned), invalid), null);
});

test('plain Enter uses the target button itself or the same-frame recorded equivalent', () => {
  const save = node('保存', { nodeId: 'save', frameId: otherFrame });
  const field = node('Order name', {
    role: 'textbox',
    inputType: 'text',
    frameId: otherFrame,
    enterButtonNodeId: save.nodeId,
  });
  const owned = snapshot(field, save, node('Delete', { nodeId: 'save' }));
  assert.equal(
    classifyBusinessWrite(
      press(owned, 'Enter', { frameId: otherFrame }),
      owned,
    ),
    'save',
  );
  const direct = snapshot(
    node('Send', { enterButtonNodeId: 'other' }),
    node('Delete', { nodeId: 'other' }),
  );
  assert.equal(classifyBusinessWrite(press(direct), direct), 'send');
  const menuItem = snapshot(
    node('Delete', { role: 'menuitem', inputType: undefined }),
  );
  assert.equal(classifyBusinessWrite(press(menuItem), menuItem), 'delete');
  const tab = snapshot(node('保存', { role: 'tab' }));
  assert.equal(classifyBusinessWrite(press(tab), tab), null);
  const link = snapshot(
    node('Delete history', { role: 'link', inputType: undefined }),
  );
  assert.equal(classifyBusinessWrite(click(link), link), 'delete');
  assert.equal(classifyBusinessWrite(press(link), link), 'delete');
  for (const role of ['switch', 'link']) {
    const native = { ...save, role, isDangerousMutation: true };
    const framed = snapshot(
      field,
      native,
      node('Delete', { nodeId: save.nodeId }),
    );
    assert.equal(
      classifyBusinessWrite(
        click(framed, { nodeId: save.nodeId, frameId: otherFrame }),
        framed,
      ),
      'save',
      role,
    );
    assert.equal(
      classifyBusinessWrite(
        press(framed, 'Enter', { frameId: otherFrame }),
        framed,
      ),
      'save',
      role,
    );
  }

  for (const readOrUnusable of [
    snapshot(field),
    snapshot(field, node('查询', { nodeId: save.nodeId, frameId: otherFrame })),
    snapshot(field, { ...save, frameId: 'main' }),
    snapshot(field, { ...save, visible: false, isDangerousMutation: true }),
    snapshot(field, { ...save, enabled: false, isDangerousMutation: true }),
    snapshot(field, { ...save, inputType: 'hidden' }),
    snapshot(field, { ...save, sensitive: true, isDangerousMutation: true }),
    snapshot(field, { ...save, role: 'tab' }),
    snapshot(field, { ...save, role: 'link', inputType: undefined }),
    snapshot(field, { ...save, role: 'textbox', inputType: 'text' }),
    snapshot(field, save, save),
    snapshot({ ...field, enabled: false }, save),
  ])
    assert.equal(
      classifyBusinessWrite(
        press(readOrUnusable, 'Enter', { frameId: otherFrame }),
        readOrUnusable,
      ),
      null,
    );
});

test('editing, moving focus and model strings do not create write intent', () => {
  const owned = snapshot(node('Save'));
  for (const key of [
    'Tab',
    'Shift+Tab',
    'ArrowDown',
    'Escape',
    'Space',
    'NumpadEnter',
    'Control+Enter',
  ])
    assert.equal(classifyBusinessWrite(press(owned, key), owned), null, key);
  for (const call of [
    { name: 'type_text', args: { target: target(owned), text: '保存' } },
    { name: 'select_option', args: { target: target(owned), value: 'delete' } },
    { name: 'hover', args: { target: target(owned) } },
    { name: 'navigate', args: { url: `${displayUrl}/submit` } },
  ])
    assert.equal(classifyBusinessWrite(call, owned), null, call.name);
  const read = snapshot(node('查询', { value: 'Save' }));
  assert.equal(
    classifyBusinessWrite(
      {
        name: 'click',
        args: {
          target: target(read),
          onDialog: 'accept',
          promptText: 'Delete',
        },
      },
      read,
    ),
    null,
  );
});

test('ledger classification does not change the broader existing policy denial', () => {
  for (const [control, kind, mutation] of [
    [node('查看保存记录'), null, true],
    [node('查询订单', { isDangerousMutation: true }), null, true],
    [node('保 存', { inputType: 'button' }), 'save', false],
  ]) {
    const owned = snapshot(control);
    const call = click(owned);
    assert.equal(classifyBusinessWrite(call, owned), kind);
    assert.equal(mutationIntent(control), mutation);
    assert.equal(
      evaluateTargetGrant({
        call,
        target: call.args.target,
        owned,
        latestResultHash: hashPayload({
          status: 'succeeded',
          snapshot: owned,
          evidence: [],
        }),
        signedOutCase: false,
        actionPolicy: 'non_submitting',
        writeScope: [],
      }).denial,
      mutation ? 'OUT_OF_SCOPE_MUTATION' : null,
    );
  }
});

// Run the real snapshot frame callback against just the DOM properties these
// controls need. No Chromium or request dispatch is involved.
function pageWithControls(fixtures) {
  class Element {
    constructor(tagName, attributes = {}) {
      this.tagName = tagName;
      this.attributes = attributes;
      this.classList = [];
    }
    getAttribute(key) {
      return this.attributes[key] ?? null;
    }
    hasAttribute(key) {
      return this.getAttribute(key) !== null;
    }
    closest() {
      return null;
    }
    matches(selector) {
      return selector === ':disabled'
        ? this.attributes.disabledByFieldset === true
        : selector
            .split(',')
            .some(
              (part) =>
                part === this.tagName ||
                (part === 'a[href]' &&
                  this.tagName === 'a' &&
                  this.hasAttribute('href')),
            );
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 100, height: 30 };
    }
  }
  class HTMLButtonElement extends Element {}
  class HTMLInputElement extends Element {}
  class HTMLTextAreaElement extends Element {}
  const forms = new Map();
  const elements = fixtures.map(
    ({
      id,
      tag = 'button',
      type = 'submit',
      textContent = tag === 'button' ? 'Continue' : '',
      liveValue = '',
      method,
      formId,
      ...attributes
    }) => {
      const Control =
        tag === 'input'
          ? HTMLInputElement
          : tag === 'textarea'
            ? HTMLTextAreaElement
            : tag === 'button'
              ? HTMLButtonElement
              : Element;
      const form =
        attributes.form !== undefined
          ? (forms.get(attributes.form) ?? null)
          : method === undefined
            ? null
            : (forms.get(formId) ??
              Object.assign(new Element('form', { method }), { elements: [] }));
      if (formId && form) forms.set(formId, form);
      const element = Object.assign(
        new Control(tag, {
          ...(id ? { 'data-testid': id } : {}),
          ...attributes,
        }),
        { type, form, textContent, value: liveValue },
      );
      form?.elements.push(element);
      return element;
    },
  );
  const dom = createContext({
    document: { querySelectorAll: () => elements },
    window: {
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
        opacity: '1',
      }),
    },
    Element,
    HTMLButtonElement,
    HTMLInputElement,
    HTMLSelectElement: class extends Element {},
    HTMLTextAreaElement,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  const frame = {
    url: () => displayUrl,
    async evaluateHandle(fn, args) {
      const value = runInContext(`(${fn})`, dom)(args);
      return {
        value,
        evaluate: async (inspect, handle) => inspect(value, handle?.value),
        dispose: async () => {},
      };
    },
  };
  return {
    url: () => displayUrl,
    title: async () => 'Orders',
    viewportSize: () => null,
    frames: () => [frame],
    mainFrame: () => frame,
  };
}

// Pair a single-line input with each native submitter. The DOM double provides
// form ownership (including controls associated by form= outside the form),
// not a pre-filled isDangerousMutation flag or enterButtonNodeId.
async function assertFormPairClassifications(fixtures) {
  const owned = await captureBrowserSnapshot(
    pageWithControls(
      fixtures.flatMap(([submitter, , , fieldRole], index) => {
        const formId = `orders-${index}`;
        const owner = { formId, method: submitter.method ?? 'POST' };
        return [
          { ...owner, tag: 'input', type: 'text', role: fieldRole },
          { form: formId, ...submitter },
        ];
      }),
    ),
  );
  assert.equal(owned.nodes.length, fixtures.length * 2);
  for (const [index, [fixture, kind, post = true]] of fixtures.entries()) {
    const field = owned.nodes[index * 2];
    const button = owned.nodes[index * 2 + 1];
    const title = JSON.stringify(fixture);
    assert.equal(button.isDangerousMutation, post ? true : undefined, title);
    assert.equal(field.enterButtonNodeId, button.nodeId, title);
    assert.equal(
      classifyBusinessWrite(click(owned, { nodeId: button.nodeId }), owned),
      kind,
      `click: ${title}`,
    );
    for (const [label, control] of [
      ['button Enter', button],
      ['field Enter', field],
    ])
      assert.equal(
        classifyBusinessWrite(
          press(owned, 'Enter', { nodeId: control.nodeId }),
          owned,
        ),
        kind,
        `${label}: ${title}`,
      );
  }
}

test('full read-only phrases, not the object of a write verb, override native POST evidence', async () => {
  await assertFormPairClassifications([
    [{ textContent: '查询' }, null],
    [{ textContent: '执行查询' }, null],
    [{ textContent: '查询订单' }, null],
    [{ textContent: 'Search orders' }, null],
    [{ textContent: 'Execute query' }, null],
    [{ textContent: '查看删除历史记录' }, null],
    [{ textContent: 'View delete history' }, null],
    [{ textContent: 'Next page' }, null],
    [{ textContent: '下一页' }, null],
    [{ textContent: '查看详情' }, null],
    [{ textContent: 'View details' }, null],
    [{ textContent: '发布历史记录 3', 'aria-label': '发布历史记录' }, null],
    [{ textContent: '保存记录列表' }, null],
    [{ textContent: '重置筛选条件' }, null],
    [{ textContent: '提交查询' }, null],
    [{ textContent: 'Confirm : selection' }, null],
    [
      { tag: 'input', type: 'submit', value: 'Submit search', id: 'Delete' },
      null,
    ],
    [{ textContent: '提交查询结果' }, 'submit'],
    [
      { tag: 'input', type: 'submit', value: 'Submit search results' },
      'submit',
    ],
    [{ textContent: '删除菜单' }, 'delete'],
    [{ textContent: '删除历史记录' }, 'delete'],
    [{ textContent: 'Delete history' }, 'delete'],
    [{ textContent: '查询并删除订单' }, 'submit'],
    [{ textContent: 'Search and delete orders' }, 'submit'],
  ]);
});

test('native POST evidence survives ARIA submitter roles for click and same-form Enter', async () => {
  await assertFormPairClassifications([
    [{ role: 'switch', textContent: '启用通知' }, 'update'],
    [
      { role: 'switch', textContent: 'Enable notifications' },
      'update',
      true,
      'button',
    ],
    [
      { role: 'link', method: 'GET', formmethod: 'pOsT' },
      'submit',
      true,
      'link',
    ],
    [{ role: 'tab', textContent: 'Continue' }, 'submit'],
    [{ tag: 'input', type: 'image', role: 'link' }, 'submit'],
    [{ role: 'switch', textContent: '查询订单' }, null],
    [{ role: 'link', textContent: 'Search orders' }, null],
    [
      { role: 'switch', textContent: '启用通知', formmethod: 'GET' },
      null,
      false,
    ],
    [{ role: 'tab', textContent: 'Save', formmethod: 'get' }, null, false],
    [
      { role: 'link', textContent: 'Delete history', formmethod: 'GET' },
      'delete',
      false,
    ],
  ]);
});

test('real links are activatable by their own label but never native form equivalents', async () => {
  const owned = await captureBrowserSnapshot(
    pageWithControls([
      { tag: 'input', type: 'text', method: 'POST' },
      { tag: 'a', href: '/history', textContent: 'Delete history' },
    ]),
  );
  const [field, link] = owned.nodes;
  assert.equal(field.enterButtonNodeId, undefined);
  assert.equal(link.role, 'link');
  assert.equal(link.inputType, undefined);
  assert.equal(link.isDangerousMutation, undefined);
  assert.equal(
    classifyBusinessWrite(
      press(owned, 'Enter', { nodeId: field.nodeId }),
      owned,
    ),
    null,
  );
  assert.equal(
    classifyBusinessWrite(click(owned, { nodeId: link.nodeId }), owned),
    'delete',
  );
  assert.equal(
    classifyBusinessWrite(
      press(owned, 'Enter', { nodeId: link.nodeId }),
      owned,
    ),
    'delete',
  );
});

test('input button captions are observed from the safe attribute, not editable or private values', async () => {
  const owned = await captureBrowserSnapshot(
    pageWithControls([
      { tag: 'input', type: 'button', value: 'Save', liveValue: 'Delete' },
      {
        tag: 'input',
        type: 'text',
        role: 'button',
        value: 'Delete',
        liveValue: 'Save',
      },
      {
        tag: 'input',
        type: 'button',
        'data-sensitive': 'true',
        'aria-label': 'Save',
        value: 'private-caption',
      },
      { type: 'button', textContent: '✓', 'aria-label': 'Save' },
      {
        type: 'button',
        id: 'Delete',
        textContent: '✓',
        'aria-label': 'View details',
      },
      {
        type: 'button',
        id: 'save-icon',
        textContent: '✓',
        'aria-label': 'Save',
      },
      { id: 'Delete-details', textContent: '查看详情', method: 'POST' },
    ]),
  );
  const [
    button,
    textField,
    privateButton,
    namedIcon,
    testIdIcon,
    obscuredName,
    read,
  ] = owned.nodes;
  assert.equal(button.value, 'Save');
  assert.equal(
    classifyBusinessWrite(click(owned, { nodeId: button.nodeId }), owned),
    'save',
  );
  assert.equal(
    mutationIntent(button),
    false,
    'caption does not change policy inputs',
  );
  assert.equal(textField.text, '');
  assert.equal(textField.value, 'Save');
  assert.equal(
    classifyBusinessWrite(click(owned, { nodeId: textField.nodeId }), owned),
    null,
  );
  assert.equal(privateButton.sensitive, true);
  assert.equal(privateButton.value, undefined);
  assert.equal(privateButton.text, '[redacted]');
  assert.equal(privateButton.name, 'Save');
  assert.equal(namedIcon.name, 'Save');
  assert.equal(namedIcon.text, '✓');
  assert.equal(testIdIcon.name, 'Delete');
  assert.equal(testIdIcon.text, '✓');
  assert.equal(
    obscuredName.name,
    'save-icon',
    'the original ARIA label is not recorded',
  );
  assert.equal(obscuredName.text, '✓');
  assert.equal(read.isDangerousMutation, true);
  for (const [control, kind] of [
    [privateButton, null],
    [namedIcon, 'save'],
    [testIdIcon, null],
    [obscuredName, null],
    [read, null],
  ])
    assert.equal(
      classifyBusinessWrite(click(owned, { nodeId: control.nodeId }), owned),
      kind,
      control.nodeId,
    );
});

test('a sensitive single-line Enter uses a non-sensitive equivalent, never its private caption', async () => {
  const owner = { formId: 'orders', method: 'POST' };
  const owned = await captureBrowserSnapshot(
    pageWithControls([
      {
        tag: 'input',
        type: 'password',
        'aria-label': 'Delete history',
        liveValue: 'fixture-value',
        ...owner,
      },
      {
        tag: 'input',
        type: 'text',
        'data-sensitive': 'true',
        'aria-label': 'Delete history',
        liveValue: 'fixture-value',
        ...owner,
      },
      { textContent: 'Save', ...owner },
      {
        textContent: 'Save',
        'data-sensitive': 'true',
        'aria-label': 'Save',
        method: 'POST',
      },
    ]),
  );
  const [password, sensitiveField, save, privateSubmitter] = owned.nodes;
  assert.equal(save.isDangerousMutation, true);
  assert.equal(save.sensitive, undefined);
  for (const field of [password, sensitiveField]) {
    assert.equal(field.sensitive, true);
    assert.equal(field.text, '[redacted]');
    assert.equal(field.value, '[redacted]');
    assert.equal(field.enterButtonNodeId, save.nodeId);
    assert.equal(
      classifyBusinessWrite(click(owned, { nodeId: field.nodeId }), owned),
      null,
    );
    const call = press(owned, 'Enter', { nodeId: field.nodeId });
    assert.equal(classifyBusinessWrite(call, owned), 'save');
    const grant = {
      target: call.args.target,
      call,
      owned,
      latestResultHash: hashPayload({
        status: 'succeeded',
        snapshot: owned,
        evidence: [],
      }),
      signedOutCase: true,
    };
    assert.equal(
      evaluateTargetGrant({
        ...grant,
        actionPolicy: 'non_submitting',
        writeScope: [],
      }).denial,
      'OUT_OF_SCOPE_MUTATION',
    );
    assert.equal(
      evaluateTargetGrant({
        ...grant,
        actionPolicy: 'approved_workflows',
        writeScope: [displayUrl],
      }).denial,
      null,
    );
  }
  assert.equal(privateSubmitter.sensitive, true);
  assert.equal(privateSubmitter.isDangerousMutation, true);
  assert.equal(
    classifyBusinessWrite(
      click(owned, { nodeId: privateSubmitter.nodeId }),
      owned,
    ),
    null,
  );
  assert.equal(
    classifyBusinessWrite(
      press(owned, 'Enter', { nodeId: privateSubmitter.nodeId }),
      owned,
    ),
    null,
  );
});

test('Enter in a native textarea is not a write, even when policy records an equivalent', async () => {
  const owner = { formId: 'orders', method: 'POST' };
  const owned = await captureBrowserSnapshot(
    pageWithControls([
      { id: 'native', tag: 'textarea', ...owner },
      { id: 'aria', tag: 'textarea', role: 'textbox', ...owner },
      { id: 'single-line', tag: 'input', type: 'text', ...owner },
      { id: 'save', textContent: 'Save', ...owner },
    ]),
  );
  const [native, overriddenRole, singleLine, save] = owned.nodes;
  assert.equal(native.role, 'textarea');
  assert.equal(overriddenRole.role, 'textbox');
  for (const field of [native, overriddenRole, singleLine])
    assert.equal(field.enterButtonNodeId, save.nodeId, 'unchanged policy hint');
  for (const { nodeId } of [native, overriddenRole])
    assert.equal(
      classifyBusinessWrite(press(owned, 'Enter', { nodeId }), owned),
      null,
    );
  assert.equal(
    classifyBusinessWrite(
      press(owned, 'Enter', { nodeId: singleLine.nodeId }),
      owned,
    ),
    'save',
  );
});

test('snapshot marks only native submitters with a real effective POST form owner', async () => {
  const fixtures = [
    { id: 'post-owner', method: 'pOsT', writes: true },
    { id: 'override-post', method: 'GET', formmethod: 'POST', writes: true },
    {
      id: 'input-image',
      tag: 'input',
      type: 'image',
      method: 'POST',
      writes: true,
    },
    { id: 'unowned', formmethod: 'post' },
    { id: 'missing-form-owner', form: 'missing', formmethod: 'POST' },
    { id: 'external-owner', formId: 'external', method: 'GET', type: 'button' },
    { id: 'external-post', form: 'external', formmethod: 'POST', writes: true },
    { id: 'external-get', form: 'external' },
    { id: 'get', method: 'get' },
    { id: 'default-get', method: null },
    { id: 'override-get', method: 'POST', formmethod: 'get' },
    { id: 'override-empty', method: 'POST', formmethod: '' },
    { id: 'invalid-method', method: 'patch' },
    { id: 'dialog', method: 'dialog' },
    { id: 'non-submit', method: 'POST', type: 'button', formmethod: 'POST' },
    { id: 'fieldset-disabled', method: 'POST', disabledByFieldset: true },
  ];
  const owned = await captureBrowserSnapshot(pageWithControls(fixtures));
  assert.equal(owned.nodes.length, fixtures.length);
  for (const fixture of fixtures) {
    const nodeId = `testid_${fixture.id}`;
    const submitter = owned.nodes.find(
      (candidate) => candidate.nodeId === nodeId,
    );
    assert.equal(submitter?.isDangerousMutation, fixture.writes, fixture.id);
    assert.equal(
      classifyBusinessWrite(click(owned, { nodeId }), owned),
      fixture.writes ? 'submit' : null,
      fixture.id,
    );
  }
  assert.equal(
    validateContract('SnapshotNode', {
      ...owned.nodes[0],
      isDangerousMutation: 'post',
    }).success,
    false,
  );
});
