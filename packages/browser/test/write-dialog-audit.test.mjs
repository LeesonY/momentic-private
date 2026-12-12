import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BrowserSessionImpl,
  DIALOG_REPLY_UNCONFIRMED_REASON,
  SessionRecorder,
  inspectActionAudit,
} from '../dist/index.js';

function identity() {
  return { projectId: randomUUID(), runId: randomUUID(), taskId: randomUUID() };
}

function fakeContext() {
  const context = new EventEmitter();
  context.isClosed = () => false;
  context.close = async () => context.emit('close');
  return context;
}

function fakePage(context) {
  return Object.assign(new EventEmitter(), {
    context: () => context,
    isClosed: () => false,
    url: () => 'https://fixture.test/approved',
    title: async () => 'Fixture page',
    viewportSize: () => null,
    frames: () => [],
  });
}

function recorderFixture(t) {
  const recorder = new SessionRecorder(identity());
  const context = fakeContext();
  const page = fakePage(context);
  recorder.attachDialogListener(context);
  t.after(() => context.close());
  return { recorder, context, page };
}

function emitDialog(page, type, reply = async (closed) => closed()) {
  const context = page.context();
  const answers = [];
  const respond = (answer) => {
    answers.push(answer);
    return reply(() => context.emit('dialogclosed', dialog));
  };
  const dialog = {
    type: () => type,
    page: () => page,
    message: () => 'Fixture dialog',
    accept: (text) => respond({ kind: 'accept', text }),
    dismiss: () => respond({ kind: 'dismiss' }),
  };
  context.emit('dialog', dialog);
  page.emit('dialog', dialog);
  return answers;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function failReply() {
  throw new Error('unavailable reply RPC');
}

test('a scoped confirm stays pending beyond driver return and a late failure survives draining', async (t) => {
  const { recorder, page } = recorderFixture(t);
  const watch = recorder.watchWriteDialogReplies(page);
  t.after(watch.stop);
  const rpc = Promise.withResolvers();
  const revoke = recorder.answerDialogsWith(page, {
    kind: 'accept',
    canAccept: () => true,
  });
  const answers = emitDialog(page, 'confirm', () => rpc.promise);
  revoke(); // The driver has returned, but its independent reply has not.
  assert.deepEqual(answers, [{ kind: 'accept', text: undefined }]);
  assert.deepEqual(recorder.takeDialogs(page), []);
  assert.equal(watch.isConfirmed(), false);

  rpc.reject(new Error('unavailable reply RPC'));
  await settle();
  assert.deepEqual(recorder.takeDialogs(page), [
    {
      type: 'confirm',
      message: 'Fixture dialog',
      outcome: 'dismissed',
      reason: DIALOG_REPLY_UNCONFIRMED_REASON,
    },
  ]);
  assert.deepEqual(recorder.takeDialogs(page), []);
  assert.equal(watch.isConfirmed(), false);
});

test('a failed prompt dismiss stays unconfirmed after the bounded queue evicts it', async (t) => {
  const { recorder, page } = recorderFixture(t);
  const watch = recorder.watchWriteDialogReplies(page);
  t.after(watch.stop);
  const revoke = recorder.answerDialogsWith(page, { kind: 'dismiss' });
  // Model a fulfilled dismiss() that swallowed TargetClosedError: no
  // matching dialogclosed event means the reply was not acknowledged.
  assert.deepEqual(
    emitDialog(page, 'prompt', async () => {}),
    [{ kind: 'dismiss' }],
  );
  revoke();
  await settle();
  assert.equal(watch.isConfirmed(), false);
  for (let i = 0; i < 11; i++) emitDialog(page, 'confirm');
  await settle();
  const records = recorder.takeDialogs(page);
  assert.equal(records.length, 10);
  assert.ok(records.every(({ type }) => type === 'confirm'));
  assert.equal(watch.isConfirmed(), false);
});

test('a scoped prompt confirms only after the reply RPC and late default dismisses succeed normally', async (t) => {
  const { recorder, page } = recorderFixture(t);
  const watch = recorder.watchWriteDialogReplies(page);
  t.after(watch.stop);
  const revoke = recorder.answerDialogsWith(page, {
    kind: 'accept',
    canAccept: () => true,
    promptText: 'Fixture input',
  });
  const rpc = Promise.withResolvers();
  const answers = emitDialog(page, 'prompt', (closed) => {
    closed();
    return rpc.promise;
  });
  revoke();
  assert.deepEqual(answers, [{ kind: 'accept', text: 'Fixture input' }]);
  assert.equal(
    watch.isConfirmed(),
    false,
    'dialogclosed is not RPC settlement',
  );
  rpc.resolve();
  await settle();
  assert.equal(watch.isConfirmed(), true);

  for (const type of ['confirm', 'beforeunload']) {
    assert.deepEqual(emitDialog(page, type), [{ kind: 'dismiss' }]);
    assert.equal(watch.isConfirmed(), false);
    await settle();
    assert.equal(watch.isConfirmed(), true);
  }
  assert.deepEqual(
    recorder.takeDialogs(page).map(({ outcome, reason }) => [outcome, reason]),
    [
      ['accepted', '按这一步的要求点了确定'],
      ['dismissed', '这一步没有要求确认，默认点了取消'],
      ['dismissed', '没有正在执行的导航，不确认离开页面'],
    ],
  );
  assert.equal(watch.isConfirmed(), true);
});

test('a watcher ignores settled and late-settling historical replies, alerts, and another page', async (t) => {
  const { recorder, context, page } = recorderFixture(t);
  const otherPage = fakePage(context);
  const oldReply = Promise.withResolvers();
  emitDialog(page, 'confirm', () => oldReply.promise);
  emitDialog(page, 'prompt', failReply);
  await settle();
  const watch = recorder.watchWriteDialogReplies(page);
  const otherWatch = recorder.watchWriteDialogReplies(otherPage);
  t.after(watch.stop);
  t.after(otherWatch.stop);
  assert.equal(watch.isConfirmed(), true);

  oldReply.reject(new Error('late failure from a previous action'));
  emitDialog(page, 'alert', failReply);
  emitDialog(otherPage, 'confirm', failReply);
  await settle();
  const ownRecords = recorder.takeDialogs(page);
  assert.deepEqual(ownRecords.map(({ type }) => type).sort(), [
    'alert',
    'confirm',
    'prompt',
  ]);
  assert.ok(
    ownRecords.every(
      ({ reason }) => reason === DIALOG_REPLY_UNCONFIRMED_REASON,
    ),
  );
  assert.equal(otherWatch.isConfirmed(), false);
  assert.equal(watch.isConfirmed(), true);
});

test('a stopped watcher does not receive new replies or affect the next action on that page', async (t) => {
  const { recorder, page } = recorderFixture(t);
  const previous = recorder.watchWriteDialogReplies(page);
  const oldReply = Promise.withResolvers();
  emitDialog(page, 'confirm', () => oldReply.promise);
  previous.stop();
  const next = recorder.watchWriteDialogReplies(page);
  t.after(next.stop);
  previous.stop();
  oldReply.reject(new Error('late failure after stop'));
  await settle();
  assert.equal(previous.isConfirmed(), false);
  assert.equal(next.isConfirmed(), true);

  const nextReply = Promise.withResolvers();
  emitDialog(page, 'confirm', async (closed) => {
    await nextReply.promise;
    closed();
  });
  assert.equal(
    next.isConfirmed(),
    false,
    'old cleanup did not clear this watch',
  );
  nextReply.resolve();
  await settle();
  assert.equal(next.isConfirmed(), true);
  next.stop();
  emitDialog(page, 'confirm', failReply);
  await settle();
  assert.equal(next.isConfirmed(), true, 'stop ends attribution');
});

test('the local session audit requires review for unconfirmed writes without changing ToolResult or legacy audits', async (t) => {
  const artifactsDir = mkdtempSync(join(tmpdir(), 'localqa-write-audit-'));
  const options = { ...identity(), artifactsDir };
  const recorder = new SessionRecorder(options);
  const context = fakeContext();
  const session = new BrowserSessionImpl(
    randomUUID(),
    options,
    context,
    fakePage(context),
    randomUUID(),
    recorder,
  );
  t.after(async () => {
    await session.close();
    rmSync(artifactsDir, { force: true, recursive: true });
  });
  const auditPath = recorder.getActionAuditPath();
  const snapshot = await session.getSnapshot();
  const call = {
    name: 'click',
    args: {
      target: {
        pageId: snapshot.pageId,
        snapshotId: snapshot.snapshotId,
        nodeId: 'fixture-button',
      },
      onDialog: 'accept',
    },
  };
  const envelope = () => ({
    requestId: randomUUID(),
    actionId: randomUUID(),
    status: 'succeeded',
    data: snapshot,
    reasonCode: null,
    evidenceRefs: [],
  });
  let expected = envelope();
  const hooks = [];
  let makeUnknown = true;
  t.mock.method(session.executor, 'execute', async (_, { onWritePhase }) => {
    hooks.push(onWritePhase);
    const intent = inspectActionAudit(auditPath).at(-1);
    assert.equal(intent.status, 'outcome_unknown', 'intent precedes dispatch');
    assert.equal(intent.outcome, null);
    onWritePhase?.('dispatching');
    if (makeUnknown) onWritePhase?.('unconfirmed');
    return { result: { ...expected }, snapshot };
  });

  const phases = [];
  const result = session.executeTool(call, {
    onWritePhase: (phase) => phases.push(phase),
  });
  assert.deepEqual(phases, ['pre_dispatch']);
  assert.equal(
    existsSync(auditPath),
    false,
    'entry precedes the lock and intent',
  );
  assert.deepEqual(await result, expected);
  assert.deepEqual(phases, ['pre_dispatch', 'dispatching', 'unconfirmed']);
  const [unknown] = inspectActionAudit(auditPath);
  assert.equal(unknown.status, 'settled');
  assert.equal(unknown.outcome, 'unknown');
  assert.equal(unknown.reasonCode, 'ACTION_OUTCOME_UNKNOWN');
  assert.equal(unknown.actionId, expected.actionId);
  assert.equal(unknown.requiresReview, true);

  makeUnknown = false;
  expected = envelope();
  const completedPhases = [];
  assert.deepEqual(
    await session.executeTool(call, {
      onWritePhase: (phase) => completedPhases.push(phase),
    }),
    expected,
  );
  assert.deepEqual(completedPhases, ['pre_dispatch', 'dispatching']);
  const completed = inspectActionAudit(auditPath).at(-1);
  assert.equal(completed.outcome, 'succeeded');
  assert.equal(completed.reasonCode, null);
  assert.equal(completed.requiresReview, false);

  expected = envelope();
  assert.deepEqual(await session.executeTool(call), expected);
  assert.equal(hooks[2], undefined, 'unclassified calls do not gain a hook');
  const legacy = inspectActionAudit(auditPath).at(-1);
  assert.ok(legacy);
  assert.equal(legacy.status, 'settled');
  assert.equal(legacy.outcome, 'succeeded');
  assert.equal(legacy.reasonCode, null);
  assert.equal(legacy.actionId, expected.actionId);
  assert.equal(legacy.requiresReview, false);
});
