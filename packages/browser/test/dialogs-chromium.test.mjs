/* global window */
// Real Chromium: native dialog handling (alert, confirm, prompt, delayed alert,
// non_submitting policy denial) and hover-triggered submenu observation.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

function identity() {
  return {
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
  };
}

function targetFor(snapshot, node) {
  return {
    snapshotId: snapshot.snapshotId,
    pageId: snapshot.pageId,
    nodeId: node.nodeId,
    frameId: node.frameId,
  };
}

async function withServer(html, run) {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

test('clicking a button that opens an alert succeeds and records the accepted alert in snapshot.dialogs', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    ...identity(),
    mode: 'non_submitting',
  });
  try {
    const page = session.getPage();
    await page.setContent(`<!doctype html><html><body><main>
      <button type="button" id="alert-btn">查看提示</button>
      <p id="after-alert">等待提示</p>
    </main><script>
      document.getElementById('alert-btn').addEventListener('click', () => {
        window.alert('保存提示：编号 A-101');
        document.getElementById('after-alert').textContent = '提示已确认';
      });
    </script></body></html>`);

    const before = await session.getSnapshot({ forceFresh: true });
    const button = before.nodes.find(
      (node) => node.role === 'button' && node.name === '查看提示',
    );
    assert.ok(button);

    // executeTool captures the post-action settled snapshot internally, which
    // drains recorder.takeDialogs(page) into result.data and caches it as
    // session.getSnapshot() (without forceFresh).
    const result = await session.executeTool({
      name: 'click',
      args: { target: targetFor(before, button) },
    });
    assert.equal(result.status, 'succeeded');

    const expectedDialogs = [
      {
        type: 'alert',
        message: '保存提示：编号 A-101',
        outcome: 'accepted',
        reason: '提示框只有「确定」',
      },
    ];
    assert.deepEqual(result.data.dialogs, expectedDialogs);

    const snapshot = await session.getSnapshot();
    assert.deepEqual(snapshot.dialogs, expectedDialogs);
    assert.ok(
      snapshot.nodes.some((node) => node.visible && node.text === '提示已确认'),
    );

    const drained = await session.getSnapshot({ forceFresh: true });
    assert.equal(
      drained.dialogs,
      undefined,
      'a subsequent fresh snapshot sees an empty dialog queue after takeDialogs drained it',
    );
  } finally {
    await session.close();
    await manager.close();
  }
});

test('confirm without onDialog is dismissed by default and runs the cancel branch', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    ...identity(),
    mode: 'non_submitting',
  });
  try {
    const page = session.getPage();
    await page.setContent(`<!doctype html><html><body><main>
      <button type="button" id="confirm-btn">打开确认框</button>
      <p id="branch">未操作</p>
    </main><script>
      document.getElementById('confirm-btn').addEventListener('click', () => {
        const confirmed = window.confirm('确定要执行此操作吗？');
        document.getElementById('branch').textContent = confirmed
          ? '已走确定分支'
          : '已走取消分支';
      });
    </script></body></html>`);

    const before = await session.getSnapshot({ forceFresh: true });
    const button = before.nodes.find(
      (node) => node.role === 'button' && node.name === '打开确认框',
    );
    assert.ok(button);

    const result = await session.executeTool({
      name: 'click',
      args: { target: targetFor(before, button) },
    });
    assert.equal(result.status, 'succeeded');

    const snapshot = await session.getSnapshot();
    assert.equal(await page.textContent('#branch'), '已走取消分支');
    assert.ok(
      snapshot.nodes.some(
        (node) => node.visible && node.text === '已走取消分支',
      ),
    );
    assert.deepEqual(snapshot.dialogs, [
      {
        type: 'confirm',
        message: '确定要执行此操作吗？',
        outcome: 'dismissed',
        reason: '这一步没有要求确认，默认点了取消',
      },
    ]);
  } finally {
    await session.close();
    await manager.close();
  }
});

test('approved click accepts only the first dialog and approved Enter supplies promptText', async () => {
  const pageHtml = `<!doctype html><html><body><main>
    <button type="button" id="confirm-btn">确认变更</button>
    <button type="button" id="prompt-btn">填写备注</button>
    <p id="confirm-out">待确认</p>
    <p id="second-out">待确认第二步</p>
    <p id="prompt-out">待输入</p>
  </main><script>
    document.getElementById('confirm-btn').addEventListener('click', () => {
      const ok = window.confirm('确定启用灰度策略吗？');
      document.getElementById('confirm-out').textContent = ok
        ? '确定分支已生效'
        : '取消分支已生效';
      document.getElementById('second-out').textContent = window.confirm('继续第二步吗？')
        ? '确认第二步'
        : '取消第二步';
    });
    document.getElementById('prompt-btn').addEventListener('click', () => {
      const text = window.prompt('请输入批次备注', '默认备注');
      document.getElementById('prompt-out').textContent =
        text === null ? '输入已取消' : '备注：' + text;
    });
  </script></body></html>`;

  await withServer(pageHtml, async (origin) => {
    const manager = new BrowserManager();
    const session = await manager.createSession({
      ...identity(),
      mode: 'approved_workflows',
      allowedOrigins: [origin],
      writeScope: [origin],
    });
    try {
      const navResult = await session.executeTool({
        name: 'navigate',
        args: { url: origin },
      });
      assert.equal(navResult.status, 'succeeded');

      const snap1 = await session.getSnapshot();
      const confirmBtn = snap1.nodes.find(
        (node) => node.role === 'button' && node.name === '确认变更',
      );
      assert.ok(confirmBtn);

      const confirmResult = await session.executeTool({
        name: 'click',
        args: {
          target: targetFor(snap1, confirmBtn),
          onDialog: 'accept',
        },
      });
      assert.equal(confirmResult.status, 'succeeded');

      const afterConfirm = await session.getSnapshot();
      assert.equal(
        await session.getPage().textContent('#confirm-out'),
        '确定分支已生效',
      );
      assert.ok(
        afterConfirm.nodes.some(
          (node) => node.visible && node.text === '确定分支已生效',
        ),
      );
      assert.equal(
        await session.getPage().textContent('#second-out'),
        '取消第二步',
      );
      const dialogs = afterConfirm.dialogs ?? [];
      assert.equal(dialogs.length, 2);
      assert.deepEqual(
        dialogs.find(({ message }) => message === '确定启用灰度策略吗？'),
        {
          type: 'confirm',
          message: '确定启用灰度策略吗？',
          outcome: 'accepted',
          reason: '按这一步的要求点了确定',
        },
      );
      // The second event may arrive after the click command has returned.
      // Either way it is dismissed, and record order follows completed replies.
      const second = dialogs.find(
        ({ message }) => message === '继续第二步吗？',
      );
      assert.equal(second?.type, 'confirm');
      assert.equal(second?.outcome, 'dismissed');

      const promptBtn = afterConfirm.nodes.find(
        (node) => node.role === 'button' && node.name === '填写备注',
      );
      assert.ok(promptBtn);

      const promptResult = await session.executeTool({
        name: 'press',
        args: {
          target: targetFor(afterConfirm, promptBtn),
          key: 'Enter',
          onDialog: 'accept',
          promptText: '紧急热修-02',
        },
      });
      assert.equal(promptResult.status, 'succeeded');

      const afterPrompt = await session.getSnapshot();
      assert.equal(
        await session.getPage().textContent('#prompt-out'),
        '备注：紧急热修-02',
      );
      assert.ok(
        afterPrompt.nodes.some(
          (node) => node.visible && node.text === '备注：紧急热修-02',
        ),
      );
      assert.deepEqual(afterPrompt.dialogs, [
        {
          type: 'prompt',
          message: '请输入批次备注',
          outcome: 'accepted',
          reason: '按这一步的要求点了确定',
        },
      ]);
    } finally {
      await session.close();
      await manager.close();
    }
  });
});

test('non_submitting click with onDialog=accept still clicks but dismisses the confirm', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    ...identity(),
    mode: 'non_submitting',
  });
  try {
    const page = session.getPage();
    await page.setContent(`<!doctype html><html><body><main>
      <button type="button" id="guarded-btn">打开确认框</button>
      <p id="dom-state">初始未点击</p>
    </main><script>
      window.clicked = 0;
      document.getElementById('guarded-btn').addEventListener('click', () => {
        window.clicked += 1;
        document.getElementById('dom-state').textContent = '按钮已被点击';
        window.confirmed = window.confirm('确定继续吗？');
      });
    </script></body></html>`);

    const before = await session.getSnapshot({ forceFresh: true });
    const button = before.nodes.find(
      (node) => node.role === 'button' && node.name === '打开确认框',
    );
    assert.ok(button);

    const result = await session.executeTool({
      name: 'click',
      args: {
        target: targetFor(before, button),
        onDialog: 'accept',
      },
    });
    assert.equal(result.status, 'succeeded');
    assert.equal(await page.evaluate(() => window.clicked), 1);
    assert.equal(await page.evaluate(() => window.confirmed), false);
    assert.deepEqual(
      result.data.dialogs?.map((d) => [d.type, d.outcome, d.reason]),
      [
        [
          'confirm',
          'dismissed',
          '只读会话或不在写入范围内，确认框和输入框一律点取消',
        ],
      ],
    );
  } finally {
    await session.close();
    await manager.close();
  }
});

test('a delayed 800ms alert appears in snapshot.dialogs on a subsequent observe', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    ...identity(),
    mode: 'non_submitting',
  });
  try {
    const page = session.getPage();
    await page.setContent(`<!doctype html><html><body><main>
      <button type="button" id="delayed-btn">稍后提醒</button>
    </main><script>
      document.getElementById('delayed-btn').addEventListener('click', () => {
        setTimeout(() => {
          window.alert('延迟 800ms 的后台提醒');
        }, 800);
      });
    </script></body></html>`);

    const before = await session.getSnapshot({ forceFresh: true });
    const button = before.nodes.find(
      (node) => node.role === 'button' && node.name === '稍后提醒',
    );
    assert.ok(button);

    const clickResult = await session.executeTool({
      name: 'click',
      args: { target: targetFor(before, button) },
    });
    assert.equal(clickResult.status, 'succeeded');
    assert.equal(clickResult.data.dialogs, undefined);

    await new Promise((resolve) => setTimeout(resolve, 1000));

    const observeResult = await session.executeTool({
      name: 'observe',
      args: {},
    });
    assert.equal(observeResult.status, 'succeeded');

    const expectedDialogs = [
      {
        type: 'alert',
        message: '延迟 800ms 的后台提醒',
        outcome: 'accepted',
        reason: '提示框只有「确定」',
      },
    ];
    assert.deepEqual(observeResult.data.dialogs, expectedDialogs);
    assert.deepEqual((await session.getSnapshot()).dialogs, expectedDialogs);
  } finally {
    await session.close();
    await manager.close();
  }
});

test('a popup startup dialog is answered without leaking into the main observation', async () => {
  await withServer(
    `<!doctype html><html><body>
      <button id="open">Open popup</button><p id="result"></p>
      <script>
        if (location.pathname === '/popup') {
          const answer = window.prompt('Popup-only message', 'Popup default');
          document.getElementById('result').textContent =
            answer === null ? 'Popup canceled' : 'Popup accepted';
        } else {
          document.getElementById('open').addEventListener('click', () => {
            window.open('/popup');
          });
        }
      </script>
    </body></html>`,
    async (origin) => {
      const manager = new BrowserManager();
      try {
        const session = await manager.createSession({
          ...identity(),
          mode: 'non_submitting',
          allowedOrigins: [origin],
        });
        const page = session.getPage();
        const context = session.getContext();
        await page.goto(origin);
        assert.equal(context.listenerCount('dialog'), 1);
        const [popup, dialog] = await Promise.all([
          page.waitForEvent('popup', { timeout: 5000 }),
          context.waitForEvent('dialog', { timeout: 5000 }),
          page
            .getByRole('button', { name: 'Open popup' })
            .click({ timeout: 5000 }),
        ]);
        assert.equal(dialog.type(), 'prompt');
        assert.ok(dialog.page() === null || dialog.page() === popup);
        assert.equal(popup.listenerCount('dialog'), 0);
        await popup
          .getByText('Popup canceled', { exact: true })
          .waitFor({ timeout: 5000 });
        await popup.close();

        const result = await session.executeTool({ name: 'observe', args: {} });
        assert.equal(result.status, 'succeeded');
        assert.equal(result.data.dialogs, undefined);
      } finally {
        await manager.close();
      }
    },
  );
});

test('hover reveals a hover-only submenu in the post-hover snapshot', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    ...identity(),
    mode: 'non_submitting',
  });
  try {
    const page = session.getPage();
    await page.setContent(`<!doctype html><html><head><style>
      .nav-group {
        display: inline-block;
      }
      .nav-group .submenu {
        display: none;
      }
      .nav-group:hover .submenu {
        display: block;
      }
    </style></head><body><main>
      <div class="nav-group">
        <button type="button" id="hover-trigger">更多菜单</button>
        <div class="submenu">
          <a href="#audit">审计日志</a>
          <span>子菜单提示项</span>
        </div>
      </div>
    </main></body></html>`);

    const before = await session.getSnapshot({ forceFresh: true });
    const trigger = before.nodes.find(
      (node) => node.role === 'button' && node.name === '更多菜单',
    );
    assert.ok(trigger);
    assert.equal(
      before.nodes.find((node) => node.name === '子菜单提示项'),
      undefined,
    );
    assert.equal(
      before.nodes.find(
        (node) => node.role === 'link' && node.name === '审计日志',
      )?.visible,
      false,
    );

    const result = await session.executeTool({
      name: 'hover',
      args: { target: targetFor(before, trigger) },
    });
    assert.equal(result.status, 'succeeded');

    const after = await session.getSnapshot();
    const submenuLink = after.nodes.find(
      (node) => node.role === 'link' && node.name === '审计日志',
    );
    assert.ok(
      submenuLink?.visible,
      'submenu link becomes visible in snapshot after hover',
    );
    const submenuItem = after.nodes.find(
      (node) => node.name === '子菜单提示项',
    );
    assert.ok(
      submenuItem?.visible,
      'submenu text node appears in snapshot after hover',
    );
  } finally {
    await session.close();
    await manager.close();
  }
});

test('a completed hover can return to an earlier fingerprint without reporting failure', async () => {
  const manager = new BrowserManager();
  const session = await manager.createSession({
    ...identity(),
    mode: 'non_submitting',
  });
  try {
    const page = session.getPage();
    await page.setContent(`<!doctype html><html><body>
      <button type="button" data-testid="hover-count">测试悬停</button>
      <p id="state">稳定状态</p>
      <script>
        window.hoverCount = 0;
        document.querySelector('button').addEventListener('mouseenter', () => {
          window.hoverCount++;
          document.getElementById('state').textContent = '稳定状态';
        });
      </script>
    </body></html>`);
    const hover = async () => {
      const snapshot = await session.getSnapshot({ forceFresh: true });
      const trigger = snapshot.nodes.find(
        (node) => node.nodeId === 'testid_hover-count',
      );
      assert.ok(trigger);
      return session.executeTool({
        name: 'hover',
        args: { target: targetFor(snapshot, trigger) },
      });
    };

    assert.equal((await hover()).status, 'succeeded');
    await page.mouse.move(0, 0);
    assert.equal((await hover()).status, 'succeeded');
    await page.mouse.move(0, 0);
    await page.locator('#state').evaluate((el) => {
      el.textContent = '临时状态';
    });
    // The pre-hover fingerprint is different; the action returns it to the
    // previous steady state. A post-dispatch repeat check would now throw.
    assert.equal((await hover()).status, 'succeeded');
    await page.mouse.move(0, 0);
    const repeated = await hover();
    assert.equal(repeated.status, 'failed');
    assert.equal(repeated.reasonCode, 'REPEATED_ACTION_LIMIT');
    assert.equal(await page.evaluate(() => window.hoverCount), 3);
  } finally {
    await session.close();
    await manager.close();
  }
});
