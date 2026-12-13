// Real Chromium fixtures for what a user can actually read on the page:
// visible text that is not itself a control (a field's validation message, a
// note, body copy) and the current content of value-bearing controls. Sensitive
// values stay out, text nodes never crowd out controls, and clipping is still
// reported honestly through `truncated`.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
}

async function session(manager, origin) {
  return manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins: [origin],
    mode: 'non_submitting',
  });
}

function target(snapshot, node) {
  return {
    snapshotId: snapshot.snapshotId,
    pageId: snapshot.pageId,
    nodeId: node.nodeId,
    frameId: node.frameId ?? 'main',
  };
}

const visibleText = (snapshot, text) =>
  snapshot.nodes.filter((node) => node.visible && node.name === text);

/** Only the read-only text node(s) carrying exactly this text. */
const textNodes = (snapshot, text) =>
  visibleText(snapshot, text).filter((node) => node.role === 'statictext');

const LOGIN_FORM = `<!doctype html><html><head><meta charset="utf-8"><title>fixture</title>
<style>
  .msg { display: none; }
  .msg.shown { display: block; }
  .msg.enter { opacity: 0.5; }
</style></head><body>
<main>
  <h2>登录</h2>
  <form id="login">
    <div class="el-form-item" id="item-user">
      <label for="user">账号</label>
      <input id="user" name="userName" placeholder="请输入账号">
      <div class="msg" id="user-msg">请输入账号</div>
    </div>
    <div class="el-form-item" id="item-pass">
      <input id="pass" name="passWord" type="password" placeholder="请输入密码">
      <div class="msg" id="pass-msg">请输入密码</div>
    </div>
    <div class="el-form-item" id="item-never">
      <input id="never" name="never" placeholder="第三个字段">
      <div class="msg" id="never-msg">这条提示从不显示</div>
    </div>
    <button type="button" id="go">登录</button>
  </form>
  <p id="note">本页仅用于验证快照，不会提交任何真实账号。</p>
</main>
<script>
  const show = (id) => {
    const el = document.getElementById(id);
    // Element-like: a transition class first, then the message stays.
    el.classList.add('enter');
    el.classList.add('shown');
    requestAnimationFrame(() => el.classList.remove('enter'));
  };
  document.getElementById('go').addEventListener('click', () => {
    show('user-msg');
    show('pass-msg');
  });
</script>
</body></html>`;

test('a visible validation message is observed and tied to its field', async () => {
  const host = await listen((req, res) => {
    if (req.url === '/login') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(LOGIN_FORM);
      return;
    }
    res.writeHead(404).end();
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, host.origin);
    await browser.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/login` },
    });
    const before = await browser.getSnapshot({ forceFresh: true });
    // Nothing is shown before the submit: no message text node yet.
    assert.deepEqual(textNodes(before, '请输入账号'), []);
    assert.deepEqual(textNodes(before, '这条提示从不显示'), []);
    const userBefore = before.nodes.find((node) => node.name === '账号');
    assert.ok(userBefore);
    assert.equal(userBefore.value, '');
    // The page's own copy is visible text a user can read.
    assert.ok(
      visibleText(before, '本页仅用于验证快照，不会提交任何真实账号。').length >
        0,
    );

    const clicked = await browser.executeTool({
      name: 'click',
      args: {
        target: target(
          before,
          before.nodes.find((node) => node.role === 'button'),
        ),
      },
    });
    assert.equal(clicked.status, 'succeeded');

    const after = await browser.getSnapshot({ forceFresh: true });
    const user = after.nodes.find(
      (node) => node.role === 'text' && node.name === '账号',
    );
    assert.ok(user, 'the account field is still observed');
    const userMessage = textNodes(after, '请输入账号');
    assert.equal(userMessage.length, 1, 'exactly one new message text node');
    assert.equal(userMessage[0].role, 'statictext');
    assert.equal(userMessage[0].text, '请输入账号');
    assert.equal(
      userMessage[0].relatedNodeId,
      user.nodeId,
      'the message points at the field it belongs to',
    );
    const pass = after.nodes.find((node) => node.role === 'password');
    assert.ok(pass);
    const passMessage = textNodes(after, '请输入密码');
    assert.equal(passMessage.length, 1);
    assert.equal(passMessage[0].relatedNodeId, pass.nodeId);
    // A message that is still display:none is not a text the user can read.
    assert.deepEqual(textNodes(after, '这条提示从不显示'), []);
    // A page-level sentence has no field to belong to.
    const note = visibleText(
      after,
      '本页仅用于验证快照，不会提交任何真实账号。',
    )[0];
    assert.ok(note);
    assert.equal(note.relatedNodeId, undefined);
    await browser.close();
  } finally {
    await manager.close();
    await host.close();
  }
});

test('a control reports its current value while a password never does', async () => {
  const host = await listen((req, res) => {
    if (req.url === '/login') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(LOGIN_FORM);
      return;
    }
    if (req.url === '/values') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html><body><main>
        <textarea id="ta" placeholder="备注"></textarea>
        <select id="sel" aria-label="角色">
          <option>浏览者</option><option>管理员</option>
        </select>
        <input id="num" type="number">
        <input id="ro" value="只读内容" readonly>
      </main></body></html>`);
      return;
    }
    res.writeHead(404).end();
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, host.origin);
    await browser.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/login` },
    });
    const start = await browser.getSnapshot({ forceFresh: true });
    const user = start.nodes.find(
      (node) => node.role === 'text' && node.name === '账号',
    );
    assert.ok(user);
    assert.equal(user.value, '', 'an empty box reports an empty value');
    assert.equal(user.name, '账号', 'the label stays in name');

    const typed = await browser.executeTool({
      name: 'type_text',
      args: { target: target(start, user), text: 'smoke_test_user' },
    });
    assert.equal(typed.status, 'succeeded');
    const afterType = await browser.getSnapshot({ forceFresh: true });
    const echoed = afterType.nodes.find((node) => node.nodeId === user.nodeId);
    assert.equal(echoed.value, 'smoke_test_user');
    assert.equal(echoed.name, '账号', 'value never replaces the label');

    // The password shows that it holds something, never the value itself.
    const password = afterType.nodes.find((node) => node.role === 'password');
    const secret = 'SENTINEL_PASSWORD_42';
    const filled = await browser.executeTool({
      name: 'type_text',
      args: { target: target(afterType, password), text: secret },
    });
    assert.equal(filled.status, 'succeeded');
    const afterPassword = await browser.getSnapshot({ forceFresh: true });
    const hidden = afterPassword.nodes.find(
      (node) => node.nodeId === password.nodeId,
    );
    assert.equal(hidden.value, '[redacted]');
    assert.equal(hidden.text, '[redacted]');
    assert.equal(hidden.sensitive, true);
    assert.equal(JSON.stringify(afterPassword).includes(secret), false);

    await browser.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/values` },
    });
    const values = await browser.getSnapshot({ forceFresh: true });
    const textarea = values.nodes.find((node) => node.role === 'textarea');
    assert.ok(textarea);
    assert.equal(textarea.value, '');
    const readOnly = values.nodes.find(
      (node) => node.role === 'text' && node.value === '只读内容',
    );
    assert.ok(readOnly);
    assert.equal(readOnly.value, '只读内容');
    const select = values.nodes.find((node) => node.role === 'select');
    assert.ok(select);
    assert.equal(select.value, '浏览者', 'a select reports its selected item');
    const selected = await browser.executeTool({
      name: 'select_option',
      args: { target: target(values, select), value: '管理员' },
    });
    assert.equal(selected.status, 'succeeded');
    const afterSelect = await browser.getSnapshot({ forceFresh: true });
    assert.equal(
      afterSelect.nodes.find((node) => node.nodeId === select.nodeId).value,
      '管理员',
    );
    await browser.close();
  } finally {
    await manager.close();
    await host.close();
  }
});

test('visible text never crowds out controls and clipping stays honest', async () => {
  const lines = Array.from(
    { length: 3000 },
    (_, index) => `<div>正文第 ${index} 行</div>`,
  ).join('');
  const host = await listen((req, res) => {
    if (req.url === '/heavy') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html><body><main>
        <button id="one">开始</button>
        <input id="search" type="search" placeholder="搜索">
        <button id="two">保存</button>
        ${lines}
        <button id="three">结束</button>
      </main></body></html>`);
      return;
    }
    res.writeHead(404).end();
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, host.origin);
    await browser.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/heavy` },
    });
    const snapshot = await browser.getSnapshot({ forceFresh: true });
    const controls = snapshot.nodes.filter(
      (node) => node.role === 'button' || node.role === 'search',
    );
    assert.deepEqual(
      controls.map((node) => node.name),
      ['开始', '搜索', '保存', '结束'],
      'every interactive control survives the text budget',
    );
    assert.ok(
      snapshot.nodes.length <= 1000,
      `node budget respected (got ${snapshot.nodes.length})`,
    );
    const texts = snapshot.nodes.filter((node) => node.role === 'statictext');
    assert.ok(texts.length > 0, 'visible text is still observed');
    assert.ok(
      texts.length <= 400,
      `text budget respected (got ${texts.length})`,
    );
    assert.equal(
      snapshot.truncated,
      true,
      'a clipped observation reports truncation',
    );
    await browser.close();
  } finally {
    await manager.close();
    await host.close();
  }
});

test('unreadable text never marks a complete observation as clipped', async () => {
  const hidden = Array.from(
    { length: 800 },
    (_, index) => `<div style="display:none">隐藏提示 ${index}</div>`,
  ).join('');
  const host = await listen((req, res) => {
    if (req.url === '/quiet') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html><body><main>
        <button id="one">开始</button>
        <input id="q" placeholder="搜索">
        ${hidden}
      </main></body></html>`);
      return;
    }
    res.writeHead(404).end();
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, host.origin);
    await browser.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/quiet` },
    });
    const snapshot = await browser.getSnapshot({ forceFresh: true });
    assert.deepEqual(
      snapshot.nodes
        .filter((node) => node.role === 'button')
        .map((n) => n.name),
      ['开始'],
    );
    assert.equal(
      snapshot.nodes
        .filter((node) => node.role === 'statictext')
        .some((node) => node.name.includes('隐藏提示')),
      false,
      'display:none text is never observed as a text node',
    );
    assert.equal(
      snapshot.truncated,
      false,
      'candidates that were never readable must not claim clipping',
    );
    await browser.close();
  } finally {
    await manager.close();
    await host.close();
  }
});

test('hidden text never spends the candidate budget a visible notice needs', async () => {
  // A collapsed menu / unexpanded select ahead of the one visible notice is the
  // common real shape: 800 invisible strings, then the message that matters.
  const hidden = Array.from(
    { length: 800 },
    (_, index) => `<div style="display:none">隐藏多语言串 ${index}</div>`,
  ).join('');
  const host = await listen((req, res) => {
    if (req.url === '/trailing') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html><body>
        ${hidden}
        <main><form>
          <div class="el-form-item">
            <input id="user" placeholder="请输入账号">
            <div class="el-form-item__error">请输入账号</div>
          </div>
        </form></main>
      </body></html>`);
      return;
    }
    res.writeHead(404).end();
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, host.origin);
    await browser.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/trailing` },
    });
    const snapshot = await browser.getSnapshot({ forceFresh: true });
    const message = textNodes(snapshot, '请输入账号');
    assert.equal(
      message.length,
      1,
      'the hidden strings did not use the budget',
    );
    const field = snapshot.nodes.find(
      (node) => node.role === 'text' && node.name === '请输入账号',
    );
    assert.ok(field);
    assert.equal(message[0].relatedNodeId, field.nodeId);
    assert.equal(
      snapshot.truncated,
      false,
      'nothing readable was dropped, so the observation is complete',
    );
    await browser.close();
  } finally {
    await manager.close();
    await host.close();
  }
});

test('a field message survives a page of body copy and clipping is reported', async () => {
  const lines = Array.from(
    { length: 700 },
    (_, index) => `<p>正文第 ${index} 段</p>`,
  ).join('');
  const host = await listen((req, res) => {
    if (req.url === '/busy') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html><body><main>
        ${lines}
        <form><div class="el-form-item">
          <input id="user" placeholder="请输入账号">
          <div class="el-form-item__error">请输入账号</div>
        </div></form>
      </main></body></html>`);
      return;
    }
    res.writeHead(404).end();
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, host.origin);
    await browser.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/busy` },
    });
    const snapshot = await browser.getSnapshot({ forceFresh: true });
    const message = textNodes(snapshot, '请输入账号');
    assert.equal(
      message.length,
      1,
      'the field message outranks ordinary body copy',
    );
    const field = snapshot.nodes.find(
      (node) => node.role === 'text' && node.name === '请输入账号',
    );
    assert.ok(field);
    assert.equal(message[0].relatedNodeId, field.nodeId);
    const texts = snapshot.nodes.filter((node) =>
      ['statictext', 'paragraph', 'label', 'cell', 'listitem'].includes(
        node.role,
      ),
    );
    assert.ok(
      texts.length <= 400,
      `text budget respected (got ${texts.length})`,
    );
    assert.equal(
      snapshot.truncated,
      true,
      'dropped visible body copy is reported',
    );
    await browser.close();
  } finally {
    await manager.close();
    await host.close();
  }
});

test("a long form's labels cannot crowd out its validation message", async () => {
  const fields = Array.from(
    { length: 460 },
    (_, index) =>
      `<div class="item"><label>字段 ${index}</label><input id="f${index}" placeholder="字段 ${index}">${
        index === 450 ? '<div class="msg">此字段不能为空</div>' : ''
      }</div>`,
  ).join('');
  const host = await listen((req, res) => {
    if (req.url === '/labels') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        `<!doctype html><html><body><main><form>${fields}</form></main></body></html>`,
      );
      return;
    }
    res.writeHead(404).end();
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, host.origin);
    await browser.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/labels` },
    });
    const snapshot = await browser.getSnapshot({ forceFresh: true });
    const message = textNodes(snapshot, '此字段不能为空');
    assert.equal(message.length, 1, 'the message outranks the labels');
    const field = snapshot.nodes.find(
      (node) => node.value === '' && node.nodeId === message[0].relatedNodeId,
    );
    assert.ok(field, 'the message names a field that is in the snapshot');
    const labels = snapshot.nodes.filter((node) => node.role === 'label');
    assert.ok(labels.length < 460, 'labels were clipped, not the message');
    const texts = snapshot.nodes.filter((node) =>
      ['statictext', 'paragraph', 'label', 'cell', 'listitem'].includes(
        node.role,
      ),
    );
    assert.ok(texts.length <= 400);
    assert.equal(snapshot.truncated, true);
    await browser.close();
  } finally {
    await manager.close();
    await host.close();
  }
});

test('native required fields become invalid only after interactive validation', async (t) => {
  const manager = new BrowserManager();
  t.after(() => manager.close());
  const browser = await session(manager, 'http://fixture.test');
  t.after(() => browser.close());
  const page = browser.getPage();
  await page.setContent(`<!doctype html><meta charset="utf-8">
    <form><input data-testid="account" required placeholder="账号">
      <input type="password" data-testid="private" required>
      <textarea data-testid="note" required></textarea>
      <select data-testid="choice" required><option value="">请选择</option></select>
      <input data-testid="optional"><input data-testid="disabled" disabled required>
      <button type="submit">Sign In</button></form>`);
  const invalid = (snap) =>
    snap.nodes.filter((n) => n.invalid).map((n) => n.name);
  const observe = () => browser.getSnapshot({ forceFresh: true });
  assert.deepEqual(invalid(await observe()), []);
  await page.locator('input').first().focus();
  assert.deepEqual(invalid(await observe()), [], 'focus alone is insufficient');
  await page.locator('button').click();
  const submitted = await observe();
  assert.deepEqual(invalid(submitted), [
    'account',
    'private',
    'note',
    'choice',
  ]);
  assert.equal(
    submitted.nodes.find((n) => n.name === 'private').sensitive,
    true,
  );
  await page.locator('input').first().fill('示例');
  assert.deepEqual(invalid(await observe()), ['private', 'note', 'choice']);
  await page.locator('form').evaluate((form) => form.reset());
  assert.deepEqual(invalid(await observe()), []);
});

test('a placeholder stays its own field and an invalid control says so', async () => {
  // The 114 shape: the validation message repeats the placeholder word for word,
  // so only `placeholder` vs a rendered text node tells them apart.
  const host = await listen((req, res) => {
    if (req.url === '/same-text') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html><head><style>
        .msg { display: none; }
        .msg.shown { display: block; }
      </style></head><body><main><form>
        <div class="item">
          <input id="user" placeholder="请输入账号">
          <div class="msg" id="user-msg">请输入账号</div>
        </div>
        <div class="item">
          <input id="pass" type="password" placeholder="请输入密码">
          <div class="msg" id="pass-msg">请输入密码</div>
        </div>
        <button type="button" id="go">登录</button>
      </form></main>
      <script>
        document.getElementById('go').addEventListener('click', () => {
          for (const id of ['user', 'pass']) {
            document.getElementById(id).setAttribute('aria-invalid', 'true');
            document.getElementById(id + '-msg').classList.add('shown');
          }
        });
      </script></body></html>`);
      return;
    }
    res.writeHead(404).end();
  });
  const manager = new BrowserManager();
  try {
    const browser = await session(manager, host.origin);
    await browser.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}/same-text` },
    });
    const before = await browser.getSnapshot({ forceFresh: true });
    const textNodesBefore = before.nodes.filter(
      (node) => node.role === 'statictext' && node.name === '请输入账号',
    );
    assert.equal(textNodesBefore.length, 0, 'no message before the click');

    await browser.executeTool({
      name: 'click',
      args: {
        target: target(
          before,
          before.nodes.find((node) => node.role === 'button'),
        ),
      },
    });
    const after = await browser.getSnapshot({ forceFresh: true });
    const field = after.nodes.find(
      (node) => node.role === 'text' && node.placeholder === '请输入账号',
    );
    assert.ok(field, 'the control keeps its own placeholder field');
    assert.equal(field.name, '请输入账号');
    assert.equal(field.invalid, true, 'aria-invalid marks the control');
    const hints = after.nodes.filter(
      (node) => node.role === 'statictext' && node.name === '请输入账号',
    );
    assert.equal(hints.length, 1, 'the message is a rendered text node');
    assert.equal(hints[0].relatedNodeId, field.nodeId);
    assert.equal(hints[0].placeholder, undefined, 'a message is not a hint');
    // The password field reports the same two pieces.
    const password = after.nodes.find((node) => node.role === 'password');
    assert.equal(password.placeholder, '请输入密码');
    assert.equal(password.invalid, true);
    assert.equal(
      after.nodes.find(
        (node) => node.role === 'statictext' && node.name === '请输入密码',
      ).relatedNodeId,
      password.nodeId,
    );
    await browser.close();
  } finally {
    await manager.close();
    await host.close();
  }
});

test('visible primary headings keep rendered text distinct from the document title', async (t) => {
  const manager = new BrowserManager();
  t.after(() => manager.close());
  const browser = await session(manager, 'http://fixture.test');
  t.after(() => browser.close());
  const page = browser.getPage();
  const observe = () => browser.getSnapshot({ forceFresh: true });
  await page.setContent(`<title>页面标题</title>
    <h1 hidden>隐藏标题</h1><div style="opacity:0"><h1>透明标题</h1></div>
    <h1 data-testid="title"><span>订单</span><span aria-hidden="true">图标</span>详情<span hidden>隐藏</span><span data-sensitive="true">私密标题</span></h1>`);
  const first = await observe();
  assert.equal(first.title, '页面标题');
  const heading = first.nodes.find((n) => n.visible && n.role === 'heading');
  assert.equal(heading.nodeId, 'testid_title');
  assert.equal(heading.text, '订单详情');
  assert.doesNotMatch(JSON.stringify(first.nodes), /隐藏|透明标题|私密标题/);

  await page.setContent(
    `<div role="heading" aria-level="1"><span>当前</span>记录</div>`,
  );
  assert.equal(
    (await observe()).nodes.find((n) => n.role === 'heading').text,
    '当前记录',
  );
  await page.setContent(`<div role="heading" aria-level="2">导航</div>
    <div role="heading" aria-level="1">应用</div>
    <h1>记录<span>详情</span></h1><h1 role="button">返回</h1>`);
  const multiple = await observe();
  assert.equal(multiple.nodes.find((n) => n.role === 'h1').text, '记录详情');
  assert.equal(multiple.nodes.find((n) => n.role === 'button').text, '返回');
  await page
    .locator('h1')
    .first()
    .evaluate((el) => el.remove());
  assert.equal(
    (await observe()).nodes.find((n) => n.role === 'h1').text,
    '应用',
  );
});

test('only adjacent visible read-only descriptions become labelled, redacted definitions', async (t) => {
  const manager = new BrowserManager();
  t.after(() => manager.close());
  const browser = await session(manager, 'http://fixture.test');
  t.after(() => browser.close());
  const page = browser.getPage();
  await page.setContent(`<dl>
    <dt>订<span>单号</span></dt><dd><span>A-</span><span>123</span><span hidden>隐藏片段</span></dd>
    <dt hidden>隐藏标签</dt><dd>无可见标签</dd><dt>联系人</dt><dd hidden>隐藏值</dd>
    <dt>令牌</dt><dd><span>私密内容</span></dd>
    <dt>备注</dt><dd>token=示例标记</dd>
    <dt>内部</dt><dd data-sensitive="true"><span>私密字段</span></dd>
    <dt>其他</dt><dd><span data-sensitive="true">私密子项</span></dd>
    <dt>别名一</dt><dt>别名二</dt><dd>多个标签</dd>
    <dt>选项</dt><dd>第一项</dd><dd>第二项</dd>
    <dt>操作</dt><dd>原文<button data-testid="edit" onclick="this.textContent='已点击'">编辑</button></dd>
    <dt>跳转</dt><dd onclick="void 0">可点击值</dd>
    <dt>修改</dt><dd>编辑中<input data-testid="field" value="原值"></dd>
    <dt>链接</dt><dd><span style="cursor:pointer">带操作的文本</span></dd>
  </dl>
  <table><tr><td class="el-descriptions__label">状态</td><td class="el-descriptions__content"><span>已完成</span></td></tr>
    <tr><td class="el-descriptions__label">访问凭证</td><td class="el-descriptions__content"><span>私密标记</span></td></tr></table>
  <div><span class="ant-descriptions-item-label">负责人</span><span class="ant-descriptions-item-content">王五</span></div>
  <div><span class="el-descriptions__label">错配</span><span class="ant-descriptions-item-content">跨组件</span></div>
  <div><span class="ant-descriptions-item-label">上一行</span></div><div><span class="ant-descriptions-item-content">下一行</span></div>
  <table><tr><th>普通列</th><td>普通值</td></tr></table>`);
  const snapshot = await browser.getSnapshot({ forceFresh: true });
  const definitions = snapshot.nodes.filter((n) => n.role === 'definition');
  assert.deepEqual(
    definitions.map((n) => [n.name, n.text]),
    [
      ['订单号', 'A-123'],
      ['令牌', '[redacted]'],
      ['备注', 'token=[redacted]'],
      ['状态', '已完成'],
      ['访问凭证', '[redacted]'],
      ['负责人', '王五'],
    ],
  );
  assert.ok(
    definitions.every((n) => n.visible && !n.enabled && !n.relatedNodeId),
  );
  assert.ok(
    snapshot.tables.some((table) =>
      table.rows.some((row) => row.cells.includes('[redacted]')),
    ),
  );
  assert.doesNotMatch(JSON.stringify(snapshot), /隐藏|私密|示例标记/);
  assert.equal(snapshot.nodes.find((n) => n.text === '普通值').role, 'cell');
  assert.equal(
    snapshot.nodes.find((n) => n.nodeId === 'testid_field').value,
    '原值',
  );
  const edit = snapshot.nodes.find((n) => n.nodeId === 'testid_edit');
  assert.equal(edit.role, 'button');
  assert.equal(edit.enabled, true);
  const clicked = await browser.executeTool({
    name: 'click',
    args: { target: target(snapshot, edit) },
  });
  assert.equal(clicked.status, 'succeeded');
  assert.equal(await page.locator('button').innerText(), '已点击');
});

test('description values survive body copy within the existing text budget', async (t) => {
  const manager = new BrowserManager();
  t.after(() => manager.close());
  const browser = await session(manager, 'http://fixture.test');
  t.after(() => browser.close());
  await browser
    .getPage()
    .setContent(
      `${'<p>正文</p>'.repeat(450)}<dl><dt>编号</dt><dd>42</dd></dl>`,
    );
  const snapshot = await browser.getSnapshot({ forceFresh: true });
  assert.equal(snapshot.nodes.find((n) => n.role === 'definition').text, '42');
  assert.equal(snapshot.nodes.length, 400);
  assert.equal(snapshot.truncated, true);
});
