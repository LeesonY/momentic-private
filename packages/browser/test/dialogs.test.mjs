// Native dialogs: the recorder answers every one (a listener means Playwright
// no longer dismisses them) and records what it did. Pure Node, fake pages.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
  BrowserManager,
  BrowserSessionImpl,
  PolicyInterceptor,
  SessionRecorder,
  ToolExecutor,
} from '../dist/index.js';

function identity() {
  return { projectId: randomUUID(), runId: randomUUID(), taskId: randomUUID() };
}

function fakePage() {
  let url = 'https://fixture.test/approved';
  return Object.assign(new EventEmitter(), {
    url: () => url,
    title: async () => '测试页面',
    viewportSize: () => null,
    frames: () => [],
    setUrl(nextUrl) {
      url = nextUrl;
    },
  });
}

function fakeContext() {
  const context = new EventEmitter();
  context.close = async () => context.emit('close');
  return context;
}

function managerWithContext(context) {
  const manager = new BrowserManager();
  manager.browser = { newContext: async () => context, close: async () => {} };
  return manager;
}

// Playwright emits the same dialog at context scope, then at page scope if it
// could identify a page. Neither event should cause a second reply.
function emitContextDialog(context, page, dialog) {
  dialog.page = () => page;
  context.emit('dialog', dialog);
  page?.emit('dialog', dialog);
}

function fakeDialog(type, message, defaultValue = '') {
  const dialog = {
    answered: null,
    replyCount: 0,
    type: () => type,
    message: () => message,
    defaultValue: () => defaultValue,
    accept: async (text) => {
      dialog.replyCount++;
      dialog.answered = { accept: true, text };
    },
    dismiss: async () => {
      dialog.replyCount++;
      dialog.answered = { accept: false };
    },
  };
  return dialog;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function recorderWithPage() {
  const recorder = new SessionRecorder(identity());
  const page = fakePage();
  recorder.attachToPage(page);
  return { recorder, page };
}

test('an alert is acknowledged and its text recorded', async () => {
  const { recorder, page } = recorderWithPage();
  const dialog = fakeDialog('alert', '保存成功：A1');
  page.emit('dialog', dialog);
  await settle();
  assert.deepEqual(dialog.answered, { accept: true, text: undefined });
  assert.deepEqual(recorder.takeDialogs(page), [
    {
      type: 'alert',
      message: '保存成功：A1',
      outcome: 'accepted',
      reason: '提示框只有「确定」',
    },
  ]);
  assert.deepEqual(recorder.takeDialogs(page), [], 'taking drains them');
});

test('a confirm nobody asked to accept is dismissed', async () => {
  const { recorder, page } = recorderWithPage();
  const dialog = fakeDialog('confirm', '确定删除记录 R-001 吗？');
  page.emit('dialog', dialog);
  await settle();
  assert.deepEqual(dialog.answered, { accept: false });
  const [record] = recorder.takeDialogs(page);
  assert.equal(record.outcome, 'dismissed');
  assert.equal(record.reason, '这一步没有要求确认，默认点了取消');
});

test('only the first confirm or prompt gets an accept, even while its reply is pending', async () => {
  const { recorder, page } = recorderWithPage();
  const revoke = recorder.answerDialogsWith(page, {
    kind: 'accept',
    canAccept: () => true,
    promptText: '新名称',
  });
  const alert = fakeDialog('alert', '开始');
  const prompt = fakeDialog('prompt', '请输入新名称', '未命名');
  const confirm = fakeDialog('confirm', '确定展开吗？');
  const accepted = prompt.accept;
  let finishReply;
  prompt.accept = async (text) => {
    await new Promise((resolve) => {
      finishReply = resolve;
    });
    await accepted(text);
  };
  page.emit('dialog', alert);
  page.emit('dialog', prompt);
  page.emit('dialog', confirm);
  await settle();
  assert.deepEqual(alert.answered, { accept: true, text: undefined });
  assert.deepEqual(confirm.answered, { accept: false });
  const completed = recorder.takeDialogs(page);
  assert.deepEqual(
    completed.map(({ type, outcome }) => [type, outcome]),
    [
      ['alert', 'accepted'],
      ['confirm', 'dismissed'],
    ],
    'the unresolved prompt is not recorded as accepted',
  );
  assert.equal(
    completed[1].reason,
    '这一步的确认授权已用过，后续弹窗默认点取消',
  );
  finishReply();
  await settle();
  assert.deepEqual(prompt.answered, { accept: true, text: '新名称' });
  assert.equal(recorder.takeDialogs(page)[0].outcome, 'accepted');

  revoke();
  const later = fakeDialog('confirm', '再确认一次？');
  page.emit('dialog', later);
  await settle();
  assert.deepEqual(later.answered, { accept: false });
  assert.equal(
    recorder.takeDialogs(page)[0].reason,
    '这一步没有要求确认，默认点了取消',
  );
});

test('revoking an unused or aborted answer prevents later confirmation', async () => {
  const { recorder, page } = recorderWithPage();
  const answer = { kind: 'accept', canAccept: () => true };
  const revoke = recorder.answerDialogsWith(page, answer);
  revoke();
  const afterDispatch = fakeDialog('confirm', '晚到的确认');
  page.emit('dialog', afterDispatch);

  const controller = new AbortController();
  recorder.answerDialogsWith(page, answer, controller.signal);
  controller.abort();
  const afterAbort = fakeDialog('prompt', '取消后输入');
  page.emit('dialog', afterAbort);
  await settle();
  assert.deepEqual(afterDispatch.answered, { accept: false });
  assert.deepEqual(afterAbort.answered, { accept: false });
  assert.ok(
    recorder
      .takeDialogs(page)
      .every(({ reason }) => reason === '这一步没有要求确认，默认点了取消'),
  );
});

test('a prompt accepted without text keeps its default value', async () => {
  const { recorder, page } = recorderWithPage();
  recorder.answerDialogsWith(page, { kind: 'accept', canAccept: () => true });
  const prompt = fakeDialog('prompt', '请输入新名称', '未命名');
  page.emit('dialog', prompt);
  await settle();
  assert.deepEqual(prompt.answered, { accept: true, text: '未命名' });
});

test('an accept refused by policy dismisses and says why', async () => {
  const { recorder, page } = recorderWithPage();
  recorder.answerDialogsWith(page, { kind: 'accept', canAccept: () => false });
  const confirm = fakeDialog('confirm', '确定删除？');
  const alert = fakeDialog('alert', '已提交');
  page.emit('dialog', confirm);
  page.emit('dialog', alert);
  await settle();
  assert.deepEqual(confirm.answered, { accept: false });
  assert.deepEqual(alert.answered, { accept: true, text: undefined });
  assert.equal(
    recorder.takeDialogs(page)[0].reason,
    '只读会话或不在写入范围内，确认框和输入框一律点取消',
  );
});

test('an accept needs write scope both at dispatch and when the dialog opens', async () => {
  const { recorder, page } = recorderWithPage();
  const policy = new PolicyInterceptor({
    mode: 'approved_workflows',
    writeScope: ['https://fixture.test/approved'],
  });
  const answer = {
    kind: 'accept',
    canAccept: () => !policy.restrictsActivation(page.url()),
  };
  for (const [from, to] of [
    ['approved', 'preview'],
    ['preview', 'approved'],
  ]) {
    page.setUrl(`https://fixture.test/${from}`);
    const revoke = recorder.answerDialogsWith(page, answer);
    page.setUrl(`https://fixture.test/${to}`);
    const dialog = fakeDialog('confirm', '确认当前页面？');
    page.emit('dialog', dialog);
    await settle();
    assert.deepEqual(dialog.answered, { accept: false });
    assert.equal(
      recorder.takeDialogs(page)[0].reason,
      '只读会话或不在写入范围内，确认框和输入框一律点取消',
    );
    revoke();
  }
});

test('an explicit dismiss is recorded as asked', async () => {
  const { recorder, page } = recorderWithPage();
  recorder.answerDialogsWith(page, { kind: 'dismiss' });
  page.emit('dialog', fakeDialog('confirm', '确定离开？'));
  await settle();
  assert.equal(recorder.takeDialogs(page)[0].reason, '按这一步的要求点了取消');
});

test('only a live navigation allows beforeunload, without permitting a confirm', async () => {
  const { recorder, page } = recorderWithPage();
  const expectLeave = async (accept) => {
    const dialog = fakeDialog('beforeunload', '确定离开？');
    page.emit('dialog', dialog);
    await settle();
    assert.equal(dialog.answered.accept, accept);
    assert.equal(
      recorder.takeDialogs(page)[0].reason,
      accept
        ? '离开页面的确认，按继续离开处理'
        : '没有正在执行的导航，不确认离开页面',
    );
  };
  const revokeInteraction = recorder.answerDialogsWith(page, {
    kind: 'accept',
    canAccept: () => true,
  });
  await expectLeave(false);
  revokeInteraction();
  const controller = new AbortController();
  recorder.answerDialogsWith(page, { kind: 'navigate' }, controller.signal);
  await expectLeave(true);
  const confirm = fakeDialog('confirm', '确认此操作？');
  page.emit('dialog', confirm);
  await settle();
  assert.deepEqual(confirm.answered, { accept: false });
  recorder.takeDialogs(page);
  controller.abort();
  await expectLeave(false);
});

test('the executor disarms beforeunload before settling, even if navigation throws', async () => {
  for (const navigationFails of [false, true]) {
    const { recorder, page } = recorderWithPage();
    const during = fakeDialog('beforeunload', '正在导航');
    const after = fakeDialog('beforeunload', '导航派发已结束');
    const ctx = {
      page,
      pageId: randomUUID(),
      stateVersion: 1,
      currentSnapshot: null,
      recorder,
      policy: new PolicyInterceptor({
        mode: 'non_submitting',
        allowedOrigins: ['https://fixture.test'],
      }),
      waiter: {
        watchNetwork: () => ({ stop() {} }),
        async navigate() {
          page.emit('dialog', during);
          if (navigationFails) throw new Error('navigation failed');
          return null;
        },
        async beginDomSettle() {
          page.emit('dialog', after);
          return {
            settle: async () => ({ stable: true, waitedMs: 0 }),
            stop: async () => {},
          };
        },
        computeFingerprint: () => 'irrelevant',
        recordAction() {},
      },
    };
    const { result } = await new ToolExecutor().execute(
      { name: 'navigate', args: { url: 'https://fixture.test/next' } },
      ctx,
    );
    assert.equal(result.status, navigationFails ? 'failed' : 'succeeded');
    if (navigationFails) page.emit('dialog', after);
    assert.deepEqual(during.answered, { accept: true, text: undefined });
    assert.deepEqual(after.answered, { accept: false });
  }
});

test('an unresolved click/press target never arms a dialog answer', async () => {
  const { recorder, page } = recorderWithPage();
  const executor = new ToolExecutor();
  const ctx = {
    page,
    pageId: randomUUID(),
    stateVersion: 1,
    currentSnapshot: null,
    recorder,
    policy: new PolicyInterceptor({
      mode: 'approved_workflows',
      writeScope: ['https://fixture.test/approved'],
    }),
    waiter: { beginDomSettle: async () => ({ stop: async () => {} }) },
  };
  const { snapshot } = await executor.execute(
    { name: 'observe', args: {} },
    ctx,
  );
  ctx.currentSnapshot = snapshot;
  let armed = 0;
  const bind = recorder.answerDialogsWith.bind(recorder);
  recorder.answerDialogsWith = (...args) => {
    armed += 1;
    return bind(...args);
  };
  for (const name of ['click', 'press']) {
    const { result } = await executor.execute(
      {
        name,
        args: {
          target: {
            pageId: ctx.pageId,
            snapshotId: snapshot.snapshotId,
            nodeId: 'missing-button',
          },
          onDialog: 'accept',
          ...(name === 'press' ? { key: 'Enter' } : {}),
        },
      },
      ctx,
    );
    assert.equal(result.reasonCode, 'TARGET_NOT_FOUND');
  }
  assert.equal(armed, 0);
});

test('failed accept or dismiss records a failed reply, not an accepted dialog', async () => {
  const { recorder, page } = recorderWithPage();
  const revoke = recorder.answerDialogsWith(page, {
    kind: 'accept',
    canAccept: () => true,
  });
  const confirm = fakeDialog('confirm', '确定？');
  confirm.accept = async () => {
    throw new Error('target page closed');
  };
  page.emit('dialog', confirm);
  await settle();
  const next = fakeDialog('confirm', '再次确认？');
  page.emit('dialog', next);
  await settle();
  assert.deepEqual(
    next.answered,
    { accept: false },
    'a failure consumes the accept',
  );
  revoke();
  const beforeunload = fakeDialog('beforeunload', '确定离开？');
  beforeunload.dismiss = async () => {
    throw new Error('target page closed');
  };
  page.emit('dialog', beforeunload);
  await settle();
  const [failedAccept, , failedDismiss] = recorder.takeDialogs(page);
  for (const record of [failedAccept, failedDismiss]) {
    assert.equal(record.outcome, 'dismissed');
    assert.equal(record.reason, '答复失败（页面可能已关闭）');
  }
});

test('dialog text is redacted, private sign-in hides it, and records are capped', async () => {
  const { recorder, page } = recorderWithPage();
  recorder.rememberAuthenticationValue('Secret_Pass_9');
  page.emit('dialog', fakeDialog('alert', '密码 Secret_Pass_9 已过期'));
  await settle();
  assert.ok(!recorder.takeDialogs(page)[0].message.includes('Secret_Pass_9'));
  recorder.beginPrivateAuthentication();
  page.emit('dialog', fakeDialog('alert', '欢迎 qa-user'));
  await settle();
  const [hidden] = recorder.takeDialogs(page);
  assert.equal(hidden.message, '（登录过程中的弹窗，内容不记录）');
  assert.equal(hidden.outcome, 'accepted');
  recorder.endPrivateAuthentication();
  for (let i = 0; i < 15; i++)
    page.emit('dialog', fakeDialog('alert', `第${i}条`));
  await settle();
  const kept = recorder.takeDialogs(page);
  assert.equal(kept.length, 10);
  assert.equal(kept.at(-1).message, '第14条');
});

test('each page keeps its own dialogs and answers', async () => {
  const { recorder, page } = recorderWithPage();
  const popup = fakePage();
  recorder.attachToPage(popup);
  recorder.answerDialogsWith(page, { kind: 'accept', canAccept: () => true });
  const onPopup = fakeDialog('confirm', '弹出页的确认');
  popup.emit('dialog', onPopup);
  await settle();
  assert.deepEqual(onPopup.answered, { accept: false });
  assert.equal(recorder.takeDialogs(page).length, 0);
  assert.equal(recorder.takeDialogs(popup).length, 1);
});

test('a session replies once to dialogs from existing pages and popups without sharing page grants or evidence', async () => {
  const ids = identity();
  const context = fakeContext();
  const page = fakePage();
  const existingPage = fakePage();
  context.pages = () => [page, existingPage];
  const recorder = new SessionRecorder(ids);
  recorder.attachDialogListener(context);
  const session = new BrowserSessionImpl(
    randomUUID(),
    ids,
    context,
    page,
    randomUUID(),
    recorder,
  );
  const revoke = recorder.answerDialogsWith(page, {
    kind: 'accept',
    canAccept: () => true,
    promptText: '仅给主页面的答复',
  });
  try {
    assert.equal(context.listenerCount('dialog'), 1);
    const popup = fakePage();
    popup.opener = async () => page;
    const other = fakeDialog('confirm', '原有标签页确认');
    const early = fakeDialog('prompt', 'popup 刚创建即询问');
    const late = fakeDialog('alert', 'popup 关闭前的提示');
    const main = fakeDialog('prompt', '主页面询问');
    emitContextDialog(context, existingPage, other);
    emitContextDialog(context, popup, early);
    context.emit('page', popup);
    emitContextDialog(context, popup, late);
    popup.emit('close');
    await settle();
    emitContextDialog(context, page, main);
    await settle();

    assert.deepEqual(
      [other, early, late, main].map((dialog) => dialog.replyCount),
      [1, 1, 1, 1],
    );
    assert.deepEqual(other.answered, { accept: false });
    assert.deepEqual(early.answered, { accept: false });
    assert.deepEqual(late.answered, { accept: true, text: undefined });
    assert.deepEqual(main.answered, { accept: true, text: '仅给主页面的答复' });
    for (const observed of [page, popup]) {
      assert.equal(observed.listenerCount('dialog'), 0);
      assert.equal(observed.listenerCount('console'), 1);
      assert.equal(observed.listenerCount('request'), 1);
    }
    assert.equal(session.getPageId(popup), undefined);
    const snapshot = await session.getSnapshot({ forceFresh: true });
    assert.deepEqual(
      snapshot.dialogs?.map(({ message }) => message),
      ['主页面询问'],
    );
    assert.deepEqual(
      recorder.takeDialogs(existingPage).map(({ message }) => message),
      ['原有标签页确认'],
    );
    assert.deepEqual(
      recorder.takeDialogs(popup).map(({ message }) => message),
      ['popup 刚创建即询问', 'popup 关闭前的提示'],
    );
  } finally {
    revoke();
    await session.close();
  }
  assert.equal(context.listenerCount('dialog'), 0);
});

test('page-less dialogs get safe replies without reading messages, using grants or entering a page queue', async () => {
  const recorder = new SessionRecorder(identity());
  const context = fakeContext();
  const page = fakePage();
  recorder.attachDialogListener(context);
  let messageReads = 0;
  let defaultReads = 0;
  const revoke = recorder.answerDialogsWith(page, {
    kind: 'accept',
    canAccept: () => true,
  });
  const alert = fakeDialog('alert', '');
  const confirm = fakeDialog('confirm', '');
  const prompt = fakeDialog('prompt', '');
  const beforeunload = fakeDialog('beforeunload', '');
  for (const dialog of [alert, confirm, prompt, beforeunload]) {
    dialog.message = () => {
      messageReads++;
      return '不应读取';
    };
    dialog.defaultValue = () => {
      defaultReads++;
      return '不应读取';
    };
    if (dialog === beforeunload) {
      revoke();
      recorder.answerDialogsWith(page, { kind: 'navigate' });
    }
    emitContextDialog(context, null, dialog);
  }
  const ownedBeforeunload = fakeDialog('beforeunload', '主页面离开确认');
  emitContextDialog(context, page, ownedBeforeunload);
  await settle();
  assert.deepEqual(alert.answered, { accept: true, text: undefined });
  for (const dialog of [confirm, prompt, beforeunload])
    assert.deepEqual(dialog.answered, { accept: false });
  assert.equal(messageReads, 0);
  assert.equal(defaultReads, 0);
  assert.deepEqual(ownedBeforeunload.answered, {
    accept: true,
    text: undefined,
  });
  assert.deepEqual(
    recorder.takeDialogs(page).map(({ message }) => message),
    ['主页面离开确认'],
  );
  await context.close();
});

test('manager subscribes before cookies, the temporary auth page and the main page', async () => {
  const context = fakeContext();
  const manager = managerWithContext(context);
  const temporary = fakePage();
  const main = fakePage();
  const cookies = [
    { name: 'session', value: 'test', domain: 'fixture.test', path: '/' },
  ];
  const localStorage = [{ name: 'fixture', value: 'restored' }];
  const sequence = [];
  const alert = fakeDialog('alert', '');
  const confirm = fakeDialog('confirm', '');
  let messageReads = 0;
  alert.message = confirm.message = () => {
    messageReads++;
    return '私密恢复内容';
  };
  context.addCookies = async (entries) => {
    assert.equal(context.listenerCount('dialog'), 1);
    assert.deepEqual(entries, cookies);
    sequence.push('cookies');
  };
  const pages = [temporary, main];
  context.newPage = async () => {
    assert.equal(context.listenerCount('dialog'), 1);
    const page = pages.shift();
    sequence.push(page === temporary ? 'temporary page' : 'main page');
    context.emit('page', page);
    return page;
  };
  temporary.goto = async () => {
    sequence.push('restore navigation');
    emitContextDialog(context, temporary, alert);
    emitContextDialog(context, temporary, confirm);
  };
  temporary.evaluate = async (_callback, items) => {
    assert.deepEqual(items, localStorage);
    sequence.push('restore storage');
  };
  temporary.close = async () => {
    sequence.push('close temporary');
  };
  try {
    const session = await manager.createSession({
      ...identity(),
      approvedAuthState: {
        cookies,
        origins: [{ origin: 'https://fixture.test', localStorage }],
      },
    });
    assert.deepEqual(sequence, [
      'cookies',
      'temporary page',
      'restore navigation',
      'restore storage',
      'close temporary',
      'main page',
    ]);
    assert.equal(context.listenerCount('dialog'), 1);
    assert.equal(temporary.listenerCount('dialog'), 0);
    assert.equal(temporary.listenerCount('console'), 0);
    assert.equal(session.getPage(), main);
    assert.equal(session.getPageId(temporary), undefined);
    assert.deepEqual(alert.answered, { accept: true, text: undefined });
    assert.deepEqual(confirm.answered, { accept: false });
    assert.equal(messageReads, 0);
    const mainAlert = fakeDialog('alert', '主页面提示');
    emitContextDialog(context, main, mainAlert);
    await settle();
    assert.deepEqual(
      (await session.getSnapshot()).dialogs?.map(({ message }) => message),
      ['主页面提示'],
    );
    assert.equal(mainAlert.replyCount, 1);
  } finally {
    await manager.close();
  }
  assert.equal(context.listenerCount('dialog'), 0);
});

test('a failed auth-state restore closes its unowned context and removes the dialog listener', async () => {
  const context = fakeContext();
  const manager = managerWithContext(context);
  const temporary = fakePage();
  const failure = new Error('localStorage unavailable');
  temporary.goto = async () => {};
  temporary.evaluate = async () => {
    throw failure;
  };
  context.newPage = async () => temporary;
  let closed = false;
  context.once('close', () => {
    closed = true;
  });
  try {
    await assert.rejects(
      manager.createSession({
        ...identity(),
        approvedAuthState: {
          origins: [{ origin: 'https://fixture.test', localStorage: [] }],
        },
      }),
      (error) => error === failure,
    );
    assert.equal(closed, true);
    assert.equal(context.listenerCount('dialog'), 0);
  } finally {
    await manager.close();
  }
});
