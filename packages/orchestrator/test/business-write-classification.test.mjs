import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { captureBrowserSnapshot } from '@localqa/browser';
import { parseContract, validateContract } from '@localqa/contracts';
import { hashPayload } from '@localqa/storage';
import {
  classifyBusinessWrite,
  classifyBusinessWriteTarget,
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
    ['确定', 'confirm'],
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
    ['Delete', { text: '查看详情', nodeId: 'testid_Delete' }], // a test ID is not a caption
  ]) {
    const owned = snapshot(node(label, overrides));
    assert.equal(classifyBusinessWrite(click(owned), owned), null, label);
  }
});

test('presentation spacing and separators preserve the action verb and object', () => {
  for (const [label, kind] of [
    ['确 定', 'confirm'],
    ['保 存', 'save'],
    ['✓ 保存', 'save'],
    ['💾 Save', 'save'],
    ['✓💾 Save', 'save'],
    ['Validate & Submit', 'submit'],
    ['批量删除', 'delete'],
    ['查看后保存', 'save'],
    ['查询并批量删除', 'delete'],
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

test('maximum-length caption exercises internal punctuation without losing its read-only meaning', () => {
  // NFKC expands each ellipsis into three periods. Internal runs used to
  // trigger quadratic matching; the result must remain a non-write caption.
  const text = `Save ${'…'.repeat(1989)} later`;
  assert.equal(text.length, 2000);
  const control = node('', { text, inputType: 'button' });
  const owned = snapshot(control);
  assert.equal(
    classifyBusinessWrite(click(owned, { nodeId: control.nodeId }), owned),
    'save',
  );
  const suffixText = `Save orders${'…'.repeat(1989)}`;
  const suffixControl = node('', { text: suffixText, inputType: 'button' });
  const suffixSnapshot = snapshot(suffixControl);
  assert.equal(suffixText.length, 2000);
  assert.equal(
    classifyBusinessWrite(
      click(suffixSnapshot, { nodeId: suffixControl.nodeId }),
      suffixSnapshot,
    ),
    'save',
  );
});

test('trusted caption conflicts favor writes; test IDs never supply action evidence', () => {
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
    ['3', { name: 'Save' }, 'save'],
    ['3', { name: 'Save', nodeId: 'testid_Save' }, null],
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

test('plain Enter uses the target itself or a proven same-frame default submitter', () => {
  const save = node('保存', { nodeId: 'save', frameId: otherFrame });
  const field = node('Order name', {
    role: 'textbox',
    inputType: 'text',
    frameId: otherFrame,
    enterButtonNodeId: save.nodeId,
    nativeImplicitSubmitNodeId: save.nodeId,
  });
  const owned = snapshot(field, save, node('Delete', { nodeId: 'save' }));
  const fieldEnter = press(owned, 'Enter', { frameId: otherFrame });
  assert.equal(classifyBusinessWrite(fieldEnter, owned), 'save');
  assert.deepEqual(classifyBusinessWriteTarget(fieldEnter, owned), {
    kind: 'save',
    node: save,
  });
  const legacyOnly = snapshot(
    { ...field, nativeImplicitSubmitNodeId: undefined },
    { ...save, isDangerousMutation: true },
  );
  assert.equal(classifyBusinessWriteTarget(fieldEnter, legacyOnly), null);
  const nativeOnly = snapshot({ ...field, enterButtonNodeId: undefined }, save);
  assert.equal(classifyBusinessWrite(fieldEnter, nativeOnly), 'save');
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
    snapshot({ ...field, nativeImplicitSubmitNodeId: 'not-recorded' }, save),
    snapshot(field, node('查询', { nodeId: save.nodeId, frameId: otherFrame })),
    snapshot(field, { ...save, frameId: 'main' }),
    snapshot(field, { ...save, visible: false, isDangerousMutation: true }),
    snapshot(field, { ...save, enabled: false, isDangerousMutation: true }),
    snapshot(field, { ...save, inputType: 'hidden' }),
    snapshot(field, { ...save, sensitive: true, isDangerousMutation: true }),
    snapshot(field, { ...save, role: 'tab' }),
    snapshot(field, { ...save, role: 'link', inputType: undefined }),
    snapshot(field, { ...save, inputType: 'button' }),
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
    closest(selector) {
      return selector === '[aria-hidden="true"]' &&
        this.getAttribute('aria-hidden') === 'true'
        ? this
        : null;
    }
    getRootNode() {
      return document;
    }
    matches(selector) {
      return selector === ':disabled'
        ? this.hasAttribute('disabled') ||
            this.attributes.disabledByFieldset === true
        : selector.split(',').some((part) => {
            const item = part.trim();
            return (
              item === this.tagName ||
              (/^\[(?:role|data-testid|data-test)\]$/.test(item) &&
                this.hasAttribute(item.slice(1, -1))) ||
              (item === 'a[href]' &&
                this.tagName === 'a' &&
                this.hasAttribute('href'))
            );
          });
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 100, height: 30 };
    }
  }
  class HTMLButtonElement extends Element {}
  class HTMLInputElement extends Element {}
  class HTMLTextAreaElement extends Element {}
  const forms = new Map();
  const groups = new Map();
  const makeForm = (method) =>
    Object.assign(new Element('form', { method }), { elements: [] });
  for (const { formId, method } of fixtures)
    if (formId && method !== undefined && !forms.has(formId))
      forms.set(formId, makeForm(method));
  const elements = fixtures.map(
    ({
      id,
      tag = 'button',
      type = 'submit',
      textContent = tag === 'button' ? 'Continue' : '',
      liveValue = '',
      method,
      formId,
      group,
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
            : (forms.get(formId) ?? makeForm(method));
      const element = Object.assign(
        new Control(tag, {
          ...(id ? { 'data-testid': id } : {}),
          ...attributes,
        }),
        {
          type,
          form,
          textContent,
          value: liveValue,
          name: attributes.name ?? '',
          disabled: Object.hasOwn(attributes, 'disabled'),
        },
      );
      // The real elements collection excludes image submitters even if the
      // image owns the form and is its default in tree order.
      if (tag !== 'input' || type !== 'image') form?.elements.push(element);
      if (group) {
        let parent = groups.get(group);
        if (!parent) {
          const members = [];
          parent = Object.assign(new Element('div'), {
            members,
            querySelectorAll: (selector) =>
              members.filter((el) => el.matches(selector)),
          });
          groups.set(group, parent);
        }
        parent.members.push(element);
        if (form && attributes.form === undefined) {
          form.parentElement = parent;
          element.parentElement = form;
        } else element.parentElement = parent;
      }
      return element;
    },
  );
  const document = { querySelectorAll: () => elements };
  const dom = createContext({
    document,
    window: {
      getComputedStyle: (el) => ({
        display: el.hasAttribute('hidden') ? 'none' : 'block',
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
// not pre-filled POST, equivalent-button, or implicit-submit metadata.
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
    assert.equal(
      field.enterButtonNodeId,
      button.inputType === 'image' ? undefined : button.nodeId,
      title,
    );
    assert.equal(field.nativeImplicitSubmitNodeId, button.nodeId, title);
    assert.equal(button.nativeImplicitSubmitNodeId, undefined, title);
    for (const [label, call] of [
      ['click', click(owned, { nodeId: button.nodeId })],
      ['button Enter', press(owned, 'Enter', { nodeId: button.nodeId })],
      ['field Enter', press(owned, 'Enter', { nodeId: field.nodeId })],
    ]) {
      assert.equal(
        classifyBusinessWrite(call, owned),
        kind,
        `${label}: ${title}`,
      );
      assert.deepEqual(
        classifyBusinessWriteTarget(call, owned),
        kind ? { kind, node: button } : null,
        `activation for ${label}: ${title}`,
      );
    }
  }
}

function grantDenial(owned, call, actionPolicy = 'approved_workflows') {
  return evaluateTargetGrant({
    call,
    target: call.args.target,
    owned,
    latestResultHash: hashPayload({
      status: 'succeeded',
      snapshot: owned,
      evidence: [],
    }),
    signedOutCase: false,
    actionPolicy,
    writeScope: actionPolicy === 'approved_workflows' ? [displayUrl] : [],
  }).denial;
}

test('v6-A #1: narrowly recognized status changes and compound commands', async (t) => {
  for (const [label, kind] of [
    ['作废工单', 'update'],
    ['审批通过', 'update'],
    ['审核驳回', 'update'],
    ['下达工单', 'update'],
    ['批量提交', 'submit'],
    ['修改并保存', 'save'],
    ['修改工单并保存', 'save'],
    ['修改', null],
    ['查看删除历史记录', null],
    ['查看作废工单', null],
    ['提交查询结果', 'submit'],
    ['✓ 保存', 'save'],
    ['Validate & Submit', 'submit'],
  ])
    await t.test(`ordinary button: ${label}`, async () => {
      const owned = await captureBrowserSnapshot(
        pageWithControls([{ type: 'button', textContent: label }]),
      );
      const at = { nodeId: owned.nodes[0].nodeId };
      assert.deepEqual(
        [
          classifyBusinessWrite(click(owned, at), owned),
          classifyBusinessWrite(press(owned, 'Enter', at), owned),
        ],
        [kind, kind],
      );
    });
  for (const [label, kind] of [
    ['查询订单并提交', 'submit'],
    ['检索工单并提交', 'submit'],
    ['查询订单并且批量提交', 'submit'],
    ['查询订单，并提交', 'submit'],
    ['查询合并订单并提交', 'submit'],
    ['查询已审核工单并删除选中的工单', 'delete'],
    ['查询订单然后提交', 'submit'],
    ['查询并批量删除', 'delete'],
    ['查看已提交并删除的订单', null],
    ['查看审批通过并提交成功的工单', null],
    ['查看归档并保存的订单', null],
    ['查看删除历史记录', null],
    ['View audit and delete history', null],
    ['检索工单并刷新列表', null],
  ])
    await t.test(`native POST: ${label}`, async () => {
      await assertFormPairClassifications([[{ textContent: label }, kind]]);
    });
});

test('v6-A #1: decorative controls trust explicit labels without changing policy names', async (t) => {
  for (const [description, control, kind, policy] of [
    [
      'testid plus aria-label',
      { id: 'order-save-icon', 'aria-label': '保存' },
      'save',
      'OUT_OF_SCOPE_MUTATION',
    ],
    [
      'testid plus title',
      { id: 'order-icon', title: '作废工单' },
      'update',
      null,
    ],
    ['testid only', { id: 'Save' }, null, 'OUT_OF_SCOPE_MUTATION'],
    [
      'explicit read caption beats write testid',
      { id: 'Save', 'aria-label': '查询订单' },
      null,
      'OUT_OF_SCOPE_MUTATION',
    ],
    [
      'visible read text does not mask an explicit write ARIA label',
      { id: 'order-icon', textContent: '查询订单', 'aria-label': '保存' },
      'save',
      null,
    ],
    [
      'visible write text beats ARIA',
      { id: 'order-icon', textContent: '保存订单', 'aria-label': '查询订单' },
      'save',
      'OUT_OF_SCOPE_MUTATION',
    ],
    [
      'editable value is not action evidence',
      {
        tag: 'input',
        type: 'text',
        role: 'button',
        id: 'edit',
        textContent: '',
        liveValue: '保存',
      },
      null,
      null,
    ],
  ])
    await t.test(description, async () => {
      const owned = await captureBrowserSnapshot(
        pageWithControls([{ type: 'button', textContent: '✓', ...control }]),
      );
      const row = owned.nodes[0];
      const call = click(owned, { nodeId: row.nodeId });
      assert.equal(
        row.name,
        control.id,
        'legacy name still comes from the test id',
      );
      assert.equal(grantDenial(owned, call, 'non_submitting'), policy);
      assert.equal(classifyBusinessWrite(call, owned), kind);
    });
});

test('v6-A #1: new label evidence does not retain a localized credential value', async () => {
  const owned = await captureBrowserSnapshot(
    pageWithControls([
      {
        type: 'button',
        textContent: '✓',
        id: 'order-icon',
        'aria-label': '保存 访问凭证：“fictional value”',
      },
    ]),
  );
  const control = owned.nodes[0];
  assert.equal(control.name, 'order-icon');
  assert.equal(control.text, '✓');
  assert.doesNotMatch(JSON.stringify(owned), /fictional|value”/);
  assert.equal(
    classifyBusinessWrite(click(owned, { nodeId: control.nodeId }), owned),
    'save',
  );
});

test('v6-A #6: complete read-only captions and pagers, with the v6-E native write controls', async (t) => {
  for (const [control, kind, post] of [
    [{ textContent: '应用筛选条件' }, null, true],
    [{ textContent: '清空筛选' }, null, true],
    [{ textContent: '刷新列表' }, null, true],
    [{ textContent: '工单明细' }, null, true],
    [{ textContent: '采购订单明细' }, null, true],
    [{ textContent: '上传工单明细' }, 'submit', true],
    [{ textContent: '导入明细' }, 'submit', true],
    [{ textContent: '后一页' }, null, true],
    [{ textContent: '2', 'aria-label': '跳转到第 2 页' }, null, true],
    [{ textContent: '2', 'aria-label': '跳转到第 8 页' }, 'submit', true],
    [{ textContent: '2', title: '跳转到第 2 页' }, 'submit', true],
    [{ textContent: '2', id: '跳转到第 2 页' }, 'submit', true],
    [{ tag: 'input', type: 'image', alt: '查询订单' }, null, true],
    [
      { tag: 'input', type: 'image', alt: '查询订单', id: 'order-image' },
      null,
      true,
    ],
    [
      { tag: 'input', type: 'image', alt: '提交查询结果', id: 'order-image' },
      'submit',
      true,
    ],
    [{ textContent: '重置列宽' }, 'update', true],
    [{ textContent: '重置密码' }, 'update', true],
    [{ textContent: '删除工单明细' }, 'delete', true],
    [{ textContent: '授权记录', role: 'link' }, 'update', true],
    [{ textContent: '发布日志（3条）', role: 'menuitem' }, 'update', true],
    [{ textContent: '确定', method: 'dialog' }, 'confirm', false],
    [
      { textContent: '确定', method: 'dialog', formmethod: 'POST' },
      'confirm',
      true,
    ],
    [
      { textContent: '确定', method: 'POST', formmethod: 'dialog' },
      'confirm',
      false,
    ],
    [{ textContent: '确定', method: 'POST' }, 'confirm', true],
    [{ textContent: '确定并删除工单', method: 'dialog' }, 'confirm', false],
    [{ textContent: '重置', method: 'POST' }, 'update', true],
  ])
    await t.test(JSON.stringify(control), async () => {
      await assertFormPairClassifications([[control, kind, post]]);
    });
  for (const [control, kind] of [
    [{ tag: 'a', href: '/grants/log', textContent: '授权记录' }, null],
    [{ tag: 'a', href: '#', textContent: '授权记录' }, 'update'],
    [
      { role: 'menuitem', type: 'button', textContent: '发布日志（3条）' },
      null,
    ],
    [{ tag: 'a', href: '/delete', textContent: '删除记录' }, 'delete'],
    [
      { role: 'menuitem', type: 'button', textContent: '删除日志（3条）' },
      'delete',
    ],
    [{ type: 'button', textContent: '确定', method: 'dialog' }, 'confirm'],
    [{ type: 'button', textContent: '确定' }, 'confirm'],
    [{ type: 'button', textContent: '重置' }, 'update'],
    [{ type: 'button', textContent: '重置列宽' }, null],
  ])
    await t.test(JSON.stringify(control), async () => {
      const owned = await captureBrowserSnapshot(pageWithControls([control]));
      const at = { nodeId: owned.nodes[0].nodeId };
      assert.deepEqual(
        [
          classifyBusinessWrite(click(owned, at), owned),
          classifyBusinessWrite(press(owned, 'Enter', at), owned),
        ],
        [kind, kind],
      );
    });
});

test('full read-only phrases, not the object of a write verb, override native POST evidence', async () => {
  await assertFormPairClassifications([
    [{ textContent: '查询' }, null],
    [{ textContent: '执行查询' }, null],
    [{ textContent: '查询订单' }, null],
    [{ textContent: '筛选' }, null],
    [{ textContent: '检索订单' }, null],
    [{ textContent: '高级查询' }, null],
    [{ textContent: 'Advanced Search' }, null],
    [{ textContent: 'Apply filters' }, null],
    [{ textContent: 'Search orders' }, null],
    [{ textContent: 'Execute query' }, null],
    [{ textContent: '查看删除历史记录' }, null],
    [{ textContent: '查看已提交并删除的订单' }, null],
    [{ textContent: 'View delete history' }, null],
    [{ textContent: 'View audit and delete history' }, null],
    [{ textContent: 'View audit / delete history' }, null],
    [{ textContent: 'Search and reset filters' }, 'update'],
    [{ textContent: 'Next page' }, null],
    [{ textContent: '下一页' }, null],
    [{ textContent: '下一页 ›' }, null],
    [{ textContent: '第 2 页' }, null],
    [{ textContent: '2', 'aria-label': '第 2 页' }, null],
    [{ textContent: '查看详情' }, null],
    [{ textContent: 'View details' }, null],
    [{ textContent: 'Details' }, null],
    [{ textContent: '展开详情' }, null],
    [{ textContent: '发布历史记录 3', 'aria-label': '发布历史记录' }, 'update'],
    [{ textContent: '发布历史记录（3条）' }, 'update'],
    [{ textContent: '保存记录列表' }, 'save'],
    [{ textContent: '重置筛选条件' }, 'update'],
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
    [{ textContent: '删除历史记录（3条）' }, 'delete'],
    [{ textContent: 'Delete history' }, 'delete'],
    [{ textContent: '✓ 保存', 'aria-label': 'Page 2' }, 'save'],
    [{ textContent: 'Validate & Submit', id: 'advanced-search' }, 'submit'],
    [{ textContent: '批量删除' }, 'delete'],
    [{ textContent: '查看后保存' }, 'save'],
    [{ textContent: '查询并批量删除' }, 'delete'],
    [{ textContent: '查询并删除订单' }, 'delete'],
    [{ textContent: 'Search and delete orders' }, 'delete'],
    [{ textContent: 'Search orders then delete selected' }, 'delete'],
    [{ textContent: 'Search orders, then delete selected' }, 'delete'],
    [{ textContent: '查询订单然后删除选中项' }, 'delete'],
  ]);
});

test('v6-E: real capture combines conflicting captions and bounded form-action evidence', async () => {
  await assertFormPairClassifications([
    [
      {
        tag: 'input',
        type: 'image',
        alt: '查询订单',
        title: '保存订单',
        formaction: '/orders/save',
      },
      'save',
    ],
    [
      {
        tag: 'input',
        type: 'image',
        id: 'order-commit',
        'aria-label': '查询订单',
        alt: '提交查询结果',
      },
      'submit',
    ],
    [
      {
        tag: 'input',
        type: 'image',
        alt: '查询订单',
        formaction: '/orders/save?secret=fixture-path-secret#fixture-fragment',
      },
      'submit',
    ],
    [
      {
        tag: 'input',
        type: 'image',
        alt: '查询订单',
        formaction: '/orders/query',
      },
      null,
    ],
    [{ textContent: '查询订单', title: '保存订单' }, 'save'],
    [{ textContent: '✓', 'aria-label': '查询订单', title: '保存订单' }, 'save'],
    [{ id: 'Save', tag: 'input', type: 'image', alt: '查询订单' }, null],
    [
      {
        method: 'dialog',
        textContent: '确定',
        onclick: 'persistOrderFixture()',
      },
      'confirm',
      false,
    ],
    [
      { textContent: '重置列宽', formaction: '/preferences/grid/reset' },
      'update',
    ],
    [
      { method: 'GET', textContent: '重置筛选', formaction: '/filters/apply' },
      'update',
      false,
    ],
    [
      {
        method: 'GET',
        textContent: '授权记录',
        role: 'link',
        formaction: '/grants/apply',
      },
      'update',
      false,
    ],
    [
      { method: 'GET', textContent: '查看已审核并提交至财务的工单' },
      null,
      false,
    ],
    [
      { method: 'GET', textContent: '查看已审核然后提交至财务的工单' },
      null,
      false,
    ],
    [
      { method: 'GET', textContent: '查询已审核工单并提交至财务' },
      'submit',
      false,
    ],
    [{ method: 'GET', textContent: '查询工单并提交至财务' }, 'submit', false],
    [{ textContent: '查询已审核工单并删除选中的工单' }, 'delete'],
  ]);
  const labels = await captureBrowserSnapshot(
    pageWithControls([
      {
        id: 'account-echo',
        textContent: '✓',
        type: 'button',
        'aria-label': '保存 fixture-auth-value',
        title: '保存 client_secret: “fixture alpha beta”，已核对订单',
      },
      {
        id: 'null-surrogate',
        textContent: '✓',
        type: 'button',
        title: '查询\0\ud83d 订单🚀',
      },
      {
        id: 'long-tail',
        textContent: '✓',
        type: 'button',
        'aria-label': `保存 ${'🚀'.repeat(185)} access_token: “fixture quote”`,
      },
      {
        id: 'overruled-aria',
        textContent: '✓',
        method: 'POST',
        'aria-label': '查询订单',
        'aria-labelledby': 'different-label',
      },
      {
        id: 'method',
        textContent: '查询订单',
        method: 'POST',
        formaction: '/orders/save?secret=fixture-path-secret#fixture-fragment',
      },
      { id: 'anchor-no-url', tag: 'a', role: 'link', textContent: '授权记录' },
      {
        id: 'anchor-real',
        tag: 'a',
        href: '/grants/log',
        textContent: '授权记录',
      },
    ]),
    {
      recorder: {
        redactAuthenticationText: (text) =>
          text.replaceAll('fixture-auth-value', '•'),
        takeDialogs: () => [],
        takeDownloads: async () => [],
        getSnapshotSummaries: () => ({
          networkSummary: [],
          consoleSummary: [],
          truncated: false,
          redacted: true,
        }),
      },
    },
  );
  const [echo, unicode, long, overridden, method, nonlink, real] = labels.nodes;
  assert.equal(echo.activationLabel, '保存 •');
  assert.deepEqual(echo.activationLabels, [
    '保存 client_secret: “[redacted]”，已核对订单',
  ]);
  assert.equal(unicode.activationLabel, '查询�� 订单🚀');
  assert.equal(unicode.activationLabel.isWellFormed(), true);
  assert.equal(Array.from(long.activationLabels[0]).length, 200);
  assert.equal(long.activationLabels[0].isWellFormed(), true);
  assert.doesNotMatch(JSON.stringify(long), /fixture quote|\bfixture\b/u);
  assert.equal(overridden.activationLabel, undefined);
  assert.equal(
    classifyBusinessWrite(click(labels, { nodeId: overridden.nodeId }), labels),
    'submit',
  );
  assert.equal(method.formActionEvidence, 'write');
  assert.equal(nonlink.hasNavigationHref, undefined);
  assert.equal(real.hasNavigationHref, true);
  assert.equal(
    classifyBusinessWrite(click(labels, { nodeId: nonlink.nodeId }), labels),
    'update',
  );
  assert.equal(
    classifyBusinessWrite(click(labels, { nodeId: real.nodeId }), labels),
    null,
  );
  assert.doesNotMatch(
    JSON.stringify(labels),
    /fixture-auth-value|fixture alpha beta|fixture-path-secret|fixture-fragment|\\u0000|\\ud83d/iu,
  );
});

test('v6-E: snapshot write evidence is optional and bounded by the generated contract', () => {
  const old = node('查询订单');
  for (const [fields, expected] of [
    [{}, true],
    [{ activationLabel: '查询' }, true],
    [{ activationLabels: ['保存', '查询', '🚀'.repeat(200)] }, true],
    [{ activationLabels: ['写', '读', '导航', '未知'] }, false],
    [{ activationLabels: ['🚀'.repeat(201)] }, false],
    [{ activationLabels: [''] }, false],
    [{ activationLabels: [null] }, false],
    [{ activationLabels: '保存' }, false],
    [{ formActionEvidence: 'write' }, true],
    [{ formActionEvidence: 'override' }, true],
    [{ formActionEvidence: '/orders/save' }, false],
    [{ formActionEvidence: null }, false],
    [{ hasNavigationHref: true }, true],
    [{ hasNavigationHref: false }, true],
    [{ hasNavigationHref: '#history' }, false],
  ]) {
    assert.equal(
      validateContract('SnapshotNode', { ...old, ...fields }).success,
      expected,
      JSON.stringify(fields),
    );
  }
});

test('numeric POST pagers require matching explicit ARIA digits, not the policy name', async () => {
  const cases = [
    [{ textContent: '2', 'aria-label': 'Page 2' }, 'Page 2', '2', null],
    [{ textContent: '2', 'aria-label': '第 2 页' }, '第 2 页', '2', null],
    [
      { textContent: '２', id: 'delete-id', 'aria-label': 'Page ２' },
      'delete-id',
      '2',
      null,
    ],
    [{ textContent: '2', 'aria-label': 'Page 8' }, 'Page 8', '8', 'submit'],
    [{ textContent: '2', id: 'Page 2' }, 'Page 2', undefined, 'submit'],
    [
      { textContent: '2', 'data-test': 'Page ２' },
      'Page ２',
      undefined,
      'submit',
    ],
    [
      { tag: 'input', type: 'submit', name: 'Page 2', value: '2' },
      'Page 2',
      undefined,
      'submit',
    ],
    [
      {
        tag: 'input',
        type: 'submit',
        name: 'order',
        id: 'pager',
        value: '2',
        'aria-label': '第 2 页',
      },
      'pager',
      '2',
      null,
    ],
    [
      {
        textContent: '2',
        'aria-label': 'Page 2',
        'aria-labelledby': 'another-label',
      },
      'Page 2',
      undefined,
      'submit',
    ],
    [
      { textContent: '✓ 保存', 'aria-label': 'Page 2' },
      'Page 2',
      undefined,
      'save',
    ],
  ];
  const owned = await captureBrowserSnapshot(
    pageWithControls(
      cases.map(([fixture]) => ({ ...fixture, method: 'POST' })),
    ),
  );
  for (const [
    index,
    [fixture, name, ariaPageNumber, kind],
  ] of cases.entries()) {
    const control = owned.nodes[index];
    const label = JSON.stringify(fixture);
    assert.equal(control.isDangerousMutation, true, label);
    assert.equal(control.name, name, label);
    assert.equal(control.ariaPageNumber, ariaPageNumber, label);
    const at = { nodeId: control.nodeId };
    assert.equal(classifyBusinessWrite(click(owned, at), owned), kind, label);
    assert.equal(
      classifyBusinessWrite(press(owned, 'Enter', at), owned),
      kind,
      label,
    );
  }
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
    [{ textContent: '✓ 保存', method: 'GET' }, 'save', false],
    [
      { role: 'link', textContent: 'Delete history', formmethod: 'GET' },
      'delete',
      false,
    ],
  ]);
});

test('real links classify by displayed action, never as native form equivalents', async () => {
  const owned = await captureBrowserSnapshot(
    pageWithControls([
      { tag: 'input', type: 'text', method: 'GET' },
      { tag: 'a', href: '/history', textContent: 'Delete history' },
      { tag: 'a', href: '/release', textContent: '发布管理' },
      { tag: 'a', href: '/queries', textContent: '保存的查询' },
      { tag: 'a', href: '/archive', textContent: '发布历史记录（3条）' },
    ]),
  );
  const [field, ...links] = owned.nodes;
  assert.equal(field.enterButtonNodeId, undefined);
  assert.equal(field.nativeImplicitSubmitNodeId, undefined);
  assert.equal(
    classifyBusinessWrite(
      press(owned, 'Enter', { nodeId: field.nodeId }),
      owned,
    ),
    null,
  );
  for (const [index, link] of links.entries()) {
    assert.equal(link.role, 'link');
    assert.equal(link.inputType, undefined);
    assert.equal(link.isDangerousMutation, undefined);
    const kind = index === 0 ? 'delete' : null;
    const target = { nodeId: link.nodeId };
    assert.equal(
      classifyBusinessWrite(click(owned, target), owned),
      kind,
      link.text,
    );
    assert.equal(
      classifyBusinessWrite(press(owned, 'Enter', target), owned),
      kind,
      link.text,
    );
  }
});

test('nearby Enter guesses preserve policy, not ledger classification, even beside another form’s POST', async () => {
  const owned = await captureBrowserSnapshot(
    pageWithControls([
      { tag: 'input', type: 'search', group: 'toolbar' },
      { type: 'button', textContent: '新增订单', group: 'toolbar' },
      { tag: 'input', type: 'search', group: 'readonly' },
      { type: 'button', textContent: '筛选', group: 'readonly' },
      {
        tag: 'input',
        type: 'search',
        group: 'cross-form',
        method: 'GET',
      },
      {
        textContent: 'Save',
        group: 'cross-form',
        formId: 'orders',
        method: 'POST',
      },
      { tag: 'input', type: 'text', form: 'orders' },
    ]),
  );
  const [search, create, filter, read, foreignSearch, save, externalInput] =
    owned.nodes;
  assert.equal(create.isDangerousMutation, undefined, 'no form');
  assert.equal(save.isDangerousMutation, true, 'native POST on its own form');
  assert.equal(
    classifyBusinessWrite(click(owned, { nodeId: create.nodeId }), owned),
    'create',
  );
  assert.equal(
    classifyBusinessWrite(click(owned, { nodeId: save.nodeId }), owned),
    'save',
  );
  const latestResultHash = hashPayload({
    status: 'succeeded',
    snapshot: owned,
    evidence: [],
  });
  for (const [field, button, denial] of [
    [search, create, 'OUT_OF_SCOPE_MUTATION'],
    [filter, read, null],
    [foreignSearch, save, 'OUT_OF_SCOPE_MUTATION'],
  ]) {
    assert.equal(field.enterButtonNodeId, button.nodeId);
    assert.equal(field.nativeImplicitSubmitNodeId, undefined);
    const call = press(owned, 'Enter', { nodeId: field.nodeId });
    assert.equal(classifyBusinessWriteTarget(call, owned), null);
    const grant = {
      call,
      target: call.args.target,
      owned,
      latestResultHash,
      signedOutCase: false,
    };
    const outside = evaluateTargetGrant({
      ...grant,
      actionPolicy: 'non_submitting',
      writeScope: [],
    });
    assert.equal(outside.denial, denial);
    assert.equal(outside.enterButton, button);
    assert.equal(
      evaluateTargetGrant({
        ...grant,
        actionPolicy: 'approved_workflows',
        writeScope: [displayUrl],
      }).denial,
      null,
    );
  }
  assert.equal(externalInput.enterButtonNodeId, save.nodeId);
  assert.equal(externalInput.nativeImplicitSubmitNodeId, save.nodeId);
  assert.deepEqual(
    classifyBusinessWriteTarget(
      press(owned, 'Enter', { nodeId: externalInput.nodeId }),
      owned,
    ),
    { kind: 'save', node: save },
  );
});

test('image defaults follow native tree order and ownership rather than the policy collection', async () => {
  const field = {
    id: 'field',
    tag: 'input',
    type: 'text',
    formId: 'orders',
    method: 'POST',
  };
  const image = { id: 'image', tag: 'input', type: 'image', form: 'orders' };
  const button = { id: 'button', textContent: 'Save', form: 'orders' };
  const cases = [
    [
      'external POST image comes before form and later query button',
      [image, field, { ...button, textContent: '查询订单' }],
      'image',
      'submit',
    ],
    [
      'GET image comes before later POST Save',
      [field, { ...image, formmethod: 'GET' }, button],
      'image',
      null,
    ],
    [
      'ordinary submitter comes before image',
      [field, button, image],
      'button',
      'save',
    ],
    [
      'rendered aria-hidden POST default is still the native activation',
      [field, { ...button, 'aria-hidden': 'true' }, image],
      'button',
      'save',
    ],
    [
      'earlier image belongs to a different form',
      [
        { ...image, form: 'other' },
        field,
        button,
        { ...field, id: 'other-field', formId: 'other' },
      ],
      'button',
      'save',
    ],
    [
      'hidden POST default is tracked without falling through',
      [field, { ...image, hidden: '' }, button],
      'image',
      'submit',
    ],
    [
      'fieldset-disabled default does not fall through',
      [field, { ...image, disabledByFieldset: true }, button],
      undefined,
      null,
    ],
  ];
  for (const [label, controls, defaultId, kind] of cases) {
    const owned = await captureBrowserSnapshot(pageWithControls(controls));
    const input = owned.nodes.find((node) => node.nodeId === 'testid_field');
    assert.equal(input.enterButtonNodeId, 'testid_button', label);
    const expectedId = defaultId ? `testid_${defaultId}` : undefined;
    assert.equal(input.nativeImplicitSubmitNodeId, expectedId, label);
    const submitter = owned.nodes.find((node) => node.nodeId === expectedId);
    if (submitter)
      assert.equal(
        classifyBusinessWrite(click(owned, { nodeId: expectedId }), owned),
        submitter.visible ? kind : null,
        label,
      );
    const call = press(owned, 'Enter', { nodeId: input.nodeId });
    assert.deepEqual(
      classifyBusinessWriteTarget(call, owned),
      kind ? { kind, node: submitter } : null,
      label,
    );
  }
});

test('v6-A #2: a native POST default can be activated by field Enter without becoming directly operable', async (t) => {
  const field = { id: 'field', tag: 'input', type: 'text', formId: 'orders' };
  const button = { id: 'save', form: 'orders', textContent: '保存' };
  for (const [label, method, patch, kind, directDenial] of [
    ['hidden POST default', 'POST', { hidden: '' }, 'save', 'TARGET_HIDDEN'],
    [
      'only aria-disabled POST default',
      'POST',
      { 'aria-disabled': 'true' },
      'save',
      'TARGET_DISABLED',
    ],
    ['hidden GET default', 'GET', { hidden: '' }, null, 'TARGET_HIDDEN'],
    [
      'hidden POST override on GET form',
      'GET',
      { hidden: '', formmethod: 'POST' },
      null,
      'TARGET_HIDDEN',
    ],
    [
      'hidden GET override on POST form',
      'POST',
      { hidden: '', formmethod: 'GET' },
      null,
      'TARGET_HIDDEN',
    ],
    [
      'rendered aria-hidden POST default',
      'POST',
      { 'aria-hidden': 'true' },
      'save',
      null,
    ],
    [
      'disabled POST default cannot activate',
      'POST',
      { disabled: '' },
      null,
      'TARGET_DISABLED',
    ],
    [
      'POST default disabled by a fieldset cannot activate',
      'POST',
      { disabledByFieldset: true },
      null,
      null,
    ],
  ])
    await t.test(label, async () => {
      const owned = await captureBrowserSnapshot(
        pageWithControls([
          { ...field, method },
          { ...button, ...patch },
          { form: 'orders', textContent: '删除工单' },
        ]),
      );
      const [input, first] = owned.nodes;
      const enter = press(owned, 'Enter', { nodeId: input.nodeId });
      const direct = click(owned, { nodeId: first.nodeId });
      assert.equal(
        input.enterButtonNodeId,
        first.nodeId,
        'legacy keyboard equivalent is unchanged',
      );
      assert.equal(grantDenial(owned, enter), null);
      assert.equal(
        grantDenial(owned, enter, 'non_submitting'),
        'OUT_OF_SCOPE_MUTATION',
      );
      assert.equal(grantDenial(owned, direct), directDenial);
      assert.equal(
        classifyBusinessWrite(direct, owned),
        directDenial ? null : 'save',
      );
      assert.deepEqual(
        classifyBusinessWriteTarget(enter, owned),
        kind ? { kind, node: first } : null,
      );
    });
});

test('v6-A #2: a form without a submitter requires proven same-owner, single-blocker POST', async (t) => {
  const field = {
    id: 'field',
    tag: 'input',
    type: 'text',
    formId: 'orders',
    group: 'editor',
  };
  const footer = {
    id: 'footer',
    form: 'orders',
    type: 'button',
    textContent: '取消',
    group: 'editor',
  };
  const blocker = { tag: 'input', type: 'text', form: 'orders' };
  for (const [label, primary, extra, kind] of [
    [
      'single text blocker, type=button footer',
      { method: 'post' },
      [],
      'submit',
    ],
    [
      'single search blocker and hidden form value',
      { method: 'POST', type: 'search' },
      [{ ...blocker, type: 'hidden' }],
      'submit',
    ],
    ['single date blocker', { method: 'POST', type: 'date' }, [], 'submit'],
    ['same-owner second field blocks', { method: 'POST' }, [blocker], null],
    [
      'same-owner date also blocks',
      { method: 'POST' },
      [{ ...blocker, type: 'date' }],
      null,
    ],
    [
      'disabled same-owner field still counts as a blocker',
      { method: 'POST' },
      [{ ...blocker, disabled: '' }],
      null,
    ],
    [
      'a blocker of a different form does not count',
      { method: 'POST' },
      [{ ...blocker, form: undefined, formId: 'other', method: 'GET' }],
      'submit',
    ],
    ['GET is ordinary', { method: 'GET' }, [], null],
    ['no form is ordinary', {}, [], null],
    [
      'textarea is ordinary even in a POST form',
      { method: 'POST', tag: 'textarea', type: '' },
      [],
      null,
    ],
  ])
    await t.test(label, async () => {
      const owned = await captureBrowserSnapshot(
        pageWithControls([{ ...field, ...primary }, footer, ...extra]),
      );
      const at = { nodeId: owned.nodes[0].nodeId };
      const enter = press(owned, 'Enter', at);
      assert.equal(owned.nodes[0].nativeImplicitSubmitNodeId, undefined);
      assert.equal(grantDenial(owned, enter), null);
      assert.equal(
        classifyBusinessWrite(click(owned, at), owned),
        null,
        'field focus is not a form submission',
      );
      assert.equal(classifyBusinessWrite(press(owned, 'Tab', at), owned), null);
      assert.equal(classifyBusinessWrite(enter, owned), kind);
    });
});

test('the disabled native default does not confer provenance or fall through to a later submitter', async () => {
  const owner = { formId: 'blocked-default', method: 'POST' };
  const owned = await captureBrowserSnapshot(
    pageWithControls([
      { ...owner, tag: 'input', type: 'text' },
      { ...owner, textContent: 'Save', disabledByFieldset: true },
      { ...owner, textContent: 'Delete' },
    ]),
  );
  const [field, disabled, later] = owned.nodes;
  assert.equal(field.enterButtonNodeId, disabled.nodeId);
  assert.equal(field.nativeImplicitSubmitNodeId, undefined);
  assert.equal(disabled.isDangerousMutation, undefined);
  assert.equal(later.isDangerousMutation, true);
  const call = press(owned, 'Enter', { nodeId: field.nodeId });
  assert.equal(classifyBusinessWriteTarget(call, owned), null);
});

test('an ambiguous native id does not alter the keyboard-policy hint', async () => {
  const owner = { formId: 'orders', method: 'POST' };
  const owned = await captureBrowserSnapshot(
    pageWithControls([
      { ...owner, id: 'field', tag: 'input', type: 'text' },
      { id: 'same', type: 'button', textContent: 'Continue' },
      { ...owner, id: 'same', textContent: 'Save' },
    ]),
  );
  const [field] = owned.nodes;
  assert.equal(field.enterButtonNodeId, 'testid_same');
  assert.equal(field.nativeImplicitSubmitNodeId, undefined);
  assert.equal(
    classifyBusinessWriteTarget(
      press(owned, 'Enter', { nodeId: field.nodeId }),
      owned,
    ),
    null,
  );
});

test('a clipped submitter cannot remain either kind of Enter target', async () => {
  const page = pageWithControls(
    Array.from({ length: 999 }, () => ({ type: 'button' })),
  );
  const owner = { formId: 'orders', method: 'POST' };
  const child = pageWithControls([
    { ...owner, id: 'clipped-pair-field', tag: 'input', type: 'text' },
    { ...owner, id: 'clipped-pair-button', textContent: 'Save' },
  ]).mainFrame();
  child.parentFrame = () => page.mainFrame();
  child.name = () => 'orders';
  page.frames = () => [page.mainFrame(), child];
  const owned = await captureBrowserSnapshot(page);
  assert.equal(owned.truncated, true);
  assert.equal(owned.nodes.length, 1000);
  const field = owned.nodes.at(-1);
  assert.equal(field.nodeId, 'testid_clipped-pair-field');
  assert.equal(field.enterButtonNodeId, undefined);
  assert.equal(field.nativeImplicitSubmitNodeId, undefined);
});

test('v6-A #2: bounded scans cannot claim that a POST form has no submitter', async () => {
  const owner = { formId: 'orders', method: 'POST' };
  const field = { ...owner, id: 'field', tag: 'input', type: 'text' };
  const owned = await captureBrowserSnapshot(
    pageWithControls([
      field,
      ...Array.from({ length: 999 }, () => ({ type: 'button' })),
      { form: 'orders', id: 'clipped-image', tag: 'input', type: 'image' },
    ]),
  );
  const input = owned.nodes[0];
  assert.equal(owned.truncated, true);
  assert.equal(input.nodeId, 'testid_field');
  assert.equal(input.nativeFormAction, undefined);
  assert.equal(
    classifyBusinessWrite(
      press(owned, 'Enter', { nodeId: input.nodeId }),
      owned,
    ),
    null,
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
    'the legacy name still prefers the test ID',
  );
  assert.equal(obscuredName.activationLabel, 'Save');
  assert.equal(privateButton.activationLabel, undefined);
  assert.equal(textField.activationLabel, undefined);
  assert.equal(obscuredName.text, '✓');
  assert.equal(read.isDangerousMutation, true);
  for (const [control, kind] of [
    [privateButton, null],
    [namedIcon, 'save'],
    [testIdIcon, null],
    [obscuredName, 'save'],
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
    assert.equal(field.nativeImplicitSubmitNodeId, save.nodeId);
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
  assert.equal(singleLine.nativeImplicitSubmitNodeId, save.nodeId);
  for (const { nodeId, nativeImplicitSubmitNodeId } of [
    native,
    overriddenRole,
  ]) {
    assert.equal(nativeImplicitSubmitNodeId, undefined);
    assert.equal(
      classifyBusinessWrite(press(owned, 'Enter', { nodeId }), owned),
      null,
    );
  }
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
  for (const extra of [
    { isDangerousMutation: 'yes' },
    { nativeImplicitSubmit: true },
    { nativeImplicitSubmitNodeId: true },
    { nativeImplicitSubmitNodeId: '' },
    { ariaPageNumber: 'Page 2' },
    { ariaPageNumber: 2 },
  ])
    assert.equal(
      validateContract('SnapshotNode', { ...owned.nodes[0], ...extra }).success,
      false,
      JSON.stringify(extra),
    );
});

// Review p156 H1: create words stay a mutation for every role. The browser
// keyword check only covers role=button, so for these menu items and links
// the grant's mutationIntent is the only guard in non_submitting runs and
// outside an approved writeScope.
test('create-word menu items and links that write immediately stay refused outside the write scope', () => {
  for (const [label, overrides, ledger] of [
    ['新建文件夹', { role: 'menuitem', inputType: undefined }, 'create'],
    ['一键创建', { role: 'menuitem', inputType: undefined }, null],
    ['新增', { role: 'link', inputType: undefined }, 'create'],
    ['快速新建', { role: 'link', inputType: undefined }, null],
    [
      '新建笔记',
      {
        role: 'link',
        inputType: undefined,
        hasNavigationHref: true,
        href: 'https://fixture.test/notes/create?title=x',
      },
      'create',
    ],
    ['新建会话', { inputType: 'button' }, 'create'],
  ]) {
    const control = node(label, overrides);
    const owned = snapshot(control);
    const call = click(owned);
    assert.equal(mutationIntent(control), true, label);
    assert.equal(
      grantDenial(owned, call, 'non_submitting'),
      'OUT_OF_SCOPE_MUTATION',
      `non_submitting: ${label}`,
    );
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
        actionPolicy: 'approved_workflows',
        writeScope: ['https://fixture.test/other'],
      }).denial,
      'OUT_OF_SCOPE_MUTATION',
      `outside writeScope: ${label}`,
    );
    // Inside the approved scope the ledger stays conservative: a create
    // entry is still a classified write (bound to a case, held, replay-safe).
    assert.equal(
      classifyBusinessWrite(call, owned),
      ledger,
      `ledger: ${label}`,
    );
    assert.equal(grantDenial(owned, call, 'approved_workflows'), null, label);
  }
});

test('list-toolbar create entries remain classified create writes (P5 is settled by evidence, not by relaxing the grant)', () => {
  for (const label of ['新建Agent', '新建Workflow', '新建任务', '新增']) {
    const control = node(label, { inputType: 'button' });
    const owned = snapshot(control);
    const call = click(owned);
    assert.equal(classifyBusinessWrite(call, owned), 'create', label);
    assert.equal(
      grantDenial(owned, call, 'non_submitting'),
      'OUT_OF_SCOPE_MUTATION',
      label,
    );
  }
  // The keyword set is unchanged: 添加/Add/New are not new create words.
  for (const label of ['添加条件', 'Add filter', 'New tab']) {
    const owned = snapshot(node(label, { inputType: 'button' }));
    assert.equal(classifyBusinessWrite(click(owned), owned), null, label);
  }
});
