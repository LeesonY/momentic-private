// Native dialogs: the recorder answers every one (a listener means Playwright
// no longer dismisses them) and records what it did. Pure Node, fake pages.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { SessionRecorder } from '../dist/index.js';

function fakePage() {
  const handlers = new Map();
  return {
    on(event, handler) {
      handlers.set(event, handler);
    },
    emit(event, value) {
      handlers.get(event)?.(value);
    },
  };
}

function fakeDialog(type, message, defaultValue = '') {
  const dialog = {
    answered: null,
    type: () => type,
    message: () => message,
    defaultValue: () => defaultValue,
    accept: async (text) => {
      dialog.answered = { accept: true, text };
    },
    dismiss: async () => {
      dialog.answered = { accept: false };
    },
  };
  return dialog;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function recorderWithPage() {
  const recorder = new SessionRecorder({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
  });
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

test('an action that asked to confirm accepts, and a prompt gets its text', async () => {
  const { recorder, page } = recorderWithPage();
  recorder.answerDialogsWith(page, { accept: true, promptText: '新名称' });
  const confirm = fakeDialog('confirm', '确定展开吗？');
  const prompt = fakeDialog('prompt', '请输入新名称', '未命名');
  page.emit('dialog', confirm);
  page.emit('dialog', prompt);
  await settle();
  assert.deepEqual(confirm.answered, { accept: true, text: undefined });
  assert.deepEqual(prompt.answered, { accept: true, text: '新名称' });
  assert.deepEqual(
    recorder.takeDialogs(page).map((record) => record.outcome),
    ['accepted', 'accepted'],
  );
  // Cleared after the action: the next confirm is dismissed again.
  recorder.answerDialogsWith(page, null);
  const later = fakeDialog('confirm', '再确认一次？');
  page.emit('dialog', later);
  await settle();
  assert.deepEqual(later.answered, { accept: false });
});

test('a prompt accepted without text keeps its default value', async () => {
  const { recorder, page } = recorderWithPage();
  recorder.answerDialogsWith(page, { accept: true });
  const prompt = fakeDialog('prompt', '请输入新名称', '未命名');
  page.emit('dialog', prompt);
  await settle();
  assert.deepEqual(prompt.answered, { accept: true, text: '未命名' });
});

test('an accept refused by policy dismisses and says why', async () => {
  const { recorder, page } = recorderWithPage();
  recorder.answerDialogsWith(page, {
    accept: false,
    refusal: '只读会话或不在写入范围内，确认框和输入框一律点取消',
  });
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

test('an explicit dismiss is recorded as asked', async () => {
  const { recorder, page } = recorderWithPage();
  recorder.answerDialogsWith(page, { accept: false });
  page.emit('dialog', fakeDialog('confirm', '确定离开？'));
  await settle();
  assert.equal(recorder.takeDialogs(page)[0].reason, '按这一步的要求点了取消');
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
  recorder.answerDialogsWith(page, { accept: true });
  const onPopup = fakeDialog('confirm', '弹出页的确认');
  popup.emit('dialog', onPopup);
  await settle();
  assert.deepEqual(onPopup.answered, { accept: false });
  assert.equal(recorder.takeDialogs(page).length, 0);
  assert.equal(recorder.takeDialogs(popup).length, 1);
});
