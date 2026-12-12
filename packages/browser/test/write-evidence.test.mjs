import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { watchWriteEvidence } from '../dist/write-evidence.js';

async function watch({ setupFails = false } = {}) {
  const context = new EventEmitter();
  const page = new EventEmitter();
  const cdp = new EventEmitter();
  context.pages = () => [page];
  context.newCDPSession = async () => {
    if (setupFails) throw new Error('CDP unavailable');
    cdp.send = async () => {};
    cdp.detach = async () => {};
    return cdp;
  };
  page.context = () => context;
  let socketFrames = 0;
  const evidenceWatch = await watchWriteEvidence(page, () => socketFrames);
  return {
    cdp,
    context,
    evidenceWatch,
    page,
    sendSocketFrame() {
      socketFrames++;
    },
  };
}

const request = (method) => ({ method: () => method });

test('completed HTTP writes are observed but are not marked outcome-unknown', async () => {
  const state = await watch();
  state.context.emit('request', request('POST'));
  assert.deepEqual(await state.evidenceWatch.finish(), {
    mutationObserved: true,
  });
});

test('GET polling alone proves no write channel', async () => {
  const state = await watch();
  state.context.emit('request', request('GET'));
  assert.deepEqual(await state.evidenceWatch.finish(), {
    mutationObserved: false,
  });
});

test('new pages, closing pages, WebSocket, native form submission and watcher setup failures stay unknown', async (t) => {
  for (const channel of [
    'new page',
    'page close',
    'WebSocket',
    'form',
    'setup',
  ]) {
    await t.test(channel, async () => {
      const state = await watch({ setupFails: channel === 'setup' });
      if (channel === 'new page')
        state.context.emit('page', new EventEmitter());
      if (channel === 'page close') state.page.emit('close');
      if (channel === 'WebSocket') state.sendSocketFrame();
      if (channel === 'form')
        state.cdp.emit('Page.frameRequestedNavigation', {
          reason: 'formSubmissionGet',
        });
      const expected = {
        mutationObserved: channel !== 'page close',
        outcomeUnknown: true,
      };
      assert.deepEqual(await state.evidenceWatch.finish(), expected);
    });
  }
});
