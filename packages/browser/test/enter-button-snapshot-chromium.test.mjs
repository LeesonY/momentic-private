import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { captureBrowserSnapshot } from '../dist/index.js';

async function withPage(run) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    return await run(page);
  } finally {
    await browser.close();
  }
}

/** The 114 login card: the button sits outside the form, no native submit. */
const LOGIN_114 = `<div class="login-card">
  <form class="el-form el-form--default">
    <input type="text" placeholder="请输入账号" class="el-input__inner">
    <input type="password" placeholder="请输入密码" class="el-input__inner">
  </form>
  <button type="button" class="fc-button">登录</button>
</div>`;

const IMAGE_SRC =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

test('the snapshot distinguishes a native Enter submitter from a policy equivalent', async () => {
  const cases = [
    {
      name: '114 card: one button outside the form',
      html: LOGIN_114,
      input: (node) => node.role === 'password',
      expected: (nodes) => nodes.find((node) => node.role === 'button')?.nodeId,
    },
    {
      name: 'native form submit button',
      html: '<form><input placeholder="请输入账号"><button type="submit">登录</button></form>',
      input: (node) => node.placeholder === '请输入账号',
      expected: (nodes) => nodes.find((node) => node.role === 'button')?.nodeId,
      nativeRole: 'button',
    },
    {
      name: 'external native submitter with a GET override and ARIA roles',
      html: `<form id="orders" method="post"></form>
        <input form="orders" role="button" placeholder="订单">
        <button form="orders" formmethod="get" role="link">保存</button>`,
      input: (node) => node.placeholder === '订单',
      expected: (nodes) => nodes.find((node) => node.role === 'link')?.nodeId,
      nativeRole: 'link',
    },
    {
      name: 'external POST image is the native default before a later query button',
      html: `<input type="image" src="${IMAGE_SRC}" width="24" height="24" form="orders" formmethod="post">
        <form id="orders"><input placeholder="订单"><button>检索订单</button></form>`,
      input: (node) => node.placeholder === '订单',
      expected: (nodes) => nodes.find((node) => node.role === 'button')?.nodeId,
      nativeRole: 'image',
      nativePost: true,
    },
    {
      name: 'first GET image is the native default before a later POST Save',
      html: `<form method="post"><input placeholder="订单">
        <input type="image" src="${IMAGE_SRC}" width="24" height="24" formmethod="get" aria-label="Details">
        <button>保存</button></form>`,
      input: (node) => node.placeholder === '订单',
      expected: (nodes) => nodes.find((node) => node.role === 'button')?.nodeId,
      nativeRole: 'image',
      post: true,
    },
    {
      name: 'a rendered aria-hidden POST button remains the native default',
      html: '<form method="post"><input placeholder="订单"><button aria-hidden="true">Save</button></form>',
      input: (node) => node.placeholder === '订单',
      expected: (nodes) => nodes.find((node) => node.role === 'button')?.nodeId,
      nativeRole: 'button',
      nativePost: true,
      post: true,
    },
    {
      name: 'nearby POST belongs to a different form',
      html: `<div class="toolbar">
        <form><input type="search" placeholder="检索订单"></form>
        <form method="post"><button>新增订单</button></form>
      </div>`,
      input: (node) => node.placeholder === '检索订单',
      expected: (nodes) =>
        nodes.find((node) => node.name === '新增订单')?.nodeId,
      post: true,
    },
    {
      name: 'two buttons in the card are ambiguous',
      html: '<div class="card"><input placeholder="请输入账号"><button>登录</button><button>取消</button></div>',
      input: (node) => node.placeholder === '请输入账号',
      expected: () => undefined,
    },
    {
      name: 'a dialog without a button does not borrow one from outside',
      html: '<div role="dialog"><input placeholder="请输入账号"></div><button>登录</button>',
      input: (node) => node.placeholder === '请输入账号',
      expected: () => undefined,
    },
    {
      name: 'a dialog with one button is the outermost scope',
      html: '<div role="dialog"><input placeholder="请输入账号"><button>登录</button></div><button>外面</button>',
      input: (node) => node.placeholder === '请输入账号',
      expected: (nodes) =>
        nodes.find((node) => node.role === 'button' && node.name === '登录')
          ?.nodeId,
    },
  ];
  for (const entry of cases) {
    await withPage(async (page) => {
      await page.setContent(entry.html);
      const snapshot = await captureBrowserSnapshot(page, {
        pageId: randomUUID(),
      });
      const input = snapshot.nodes.find(entry.input);
      assert.ok(input, `${entry.name}: input present`);
      const buttonNodeId = entry.expected(snapshot.nodes);
      if (entry.post) assert.ok(buttonNodeId, `${entry.name}: POST present`);
      assert.equal(input.enterButtonNodeId, buttonNodeId, entry.name);
      const native = entry.nativeRole
        ? snapshot.nodes.find((node) => node.role === entry.nativeRole)
        : undefined;
      if (entry.nativeRole) {
        assert.ok(native, `${entry.name}: native default present`);
        assert.equal(native.isDangerousMutation, entry.nativePost, entry.name);
      }
      assert.equal(
        input.nativeImplicitSubmitNodeId,
        native?.nodeId,
        entry.name,
      );
      if (buttonNodeId) {
        const button = snapshot.nodes.find(
          (node) => node.nodeId === buttonNodeId,
        );
        assert.ok(button, `${entry.name}: button present`);
        assert.equal(button.isDangerousMutation, entry.post, entry.name);
        assert.equal(button.nativeImplicitSubmitNodeId, undefined, entry.name);
      }
    });
  }
});

test('POST Enter can activate a non-clickable default or submit a form with one blocker', async () => {
  const cases = [
    [
      'hidden default',
      'post',
      '<button id="default" hidden>保存</button>',
      'implicit_post_button',
      'default',
    ],
    [
      'only aria-disabled default',
      'post',
      '<button id="default" aria-disabled="true">保存</button>',
      'implicit_post_button',
      'default',
    ],
    [
      'single blocker, local footer',
      'post',
      '<button type="button">取消</button>',
      'implicit_post_form',
      'form',
    ],
    [
      'second blocker',
      'post',
      '<input placeholder="备注"><button type="button">取消</button>',
      undefined,
      null,
    ],
    [
      'native disabled default',
      'post',
      '<button id="default" disabled>保存</button><button id="later">提交</button>',
      undefined,
      null,
    ],
    [
      'GET hidden default stays outside the new POST evidence',
      'get',
      '<button id="default" hidden>保存</button>',
      undefined,
      'default',
    ],
  ];
  for (const [label, method, controls, expected, submitter] of cases)
    await withPage(async (page) => {
      await page.setContent(
        `<form method="${method}"><input id="order" placeholder="订单">${controls}</form>`,
      );
      // Observe the browser's native submit event without requesting a URL or
      // writing any data. A null submitter is the form's own submission.
      await page.locator('form').evaluate((form) => {
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          form.dataset.submittedBy = event.submitter?.id ?? 'form';
        });
      });
      const { nodes } = await captureBrowserSnapshot(page, {
        pageId: randomUUID(),
      });
      const field = nodes.find((node) => node.placeholder === '订单');
      assert.ok(field, label);
      assert.equal(field.nativeFormAction, expected, label);
      if (expected === 'implicit_post_button') {
        const button = nodes.find(
          (node) => node.nodeId === field.nativeImplicitSubmitNodeId,
        );
        assert.ok(button, label);
        assert.ok(!button.visible || !button.enabled, label);
        assert.equal(button.isDangerousMutation, undefined, label);
      } else assert.equal(field.nativeImplicitSubmitNodeId, undefined, label);
      await page.locator('#order').press('Enter');
      assert.equal(
        await page.locator('form').getAttribute('data-submitted-by'),
        submitter,
        label,
      );
    });
});

test('write classification metadata does not replace the legacy snapshot captions', async () => {
  await withPage(async (page) => {
    await page.setContent(`
      <button type="button" data-testid="order-save-icon" aria-label="保存">✓</button>
      <button type="button" data-testid="void-icon" title="作废工单">✓</button>
      <form method="post">
        <button data-testid="pager" aria-label="跳转到第 2 页">2</button>
        <input type="image" data-testid="query-image" src="${IMAGE_SRC}" width="24" height="24" alt="查询订单">
      </form>
      <dialog open><form method="dialog"><button data-testid="local-confirm">确定</button></form></dialog>
      <form method="post"><button data-testid="post-confirm">确定</button></form>`);
    const { nodes } = await captureBrowserSnapshot(page, {
      pageId: randomUUID(),
    });
    const byId = (id) => {
      const node = nodes.find((item) => item.nodeId === `testid_${id}`);
      assert.ok(node, id);
      assert.equal(node.name, id);
      return node;
    };
    const save = byId('order-save-icon');
    assert.equal(save.text, '✓');
    assert.equal(save.activationLabel, '保存');
    assert.equal(byId('void-icon').activationLabel, '作废工单');
    assert.equal(byId('pager').ariaPageNumber, '2');
    assert.equal(byId('query-image').activationLabel, '查询订单');
    assert.equal(byId('query-image').isDangerousMutation, true);
    assert.equal(byId('local-confirm').nativeFormAction, 'dialog_submit');
    assert.equal(byId('post-confirm').nativeFormAction, undefined);
    assert.equal(byId('post-confirm').isDangerousMutation, true);
  });
});
