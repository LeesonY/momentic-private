import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';
import {
  BrowserSessionImpl,
  DIALOG_REPLY_UNCONFIRMED_REASON,
  SessionRecorder,
} from '../dist/index.js';

function identity() {
  return { projectId: randomUUID(), runId: randomUUID(), taskId: randomUUID() };
}

async function within(promise, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 8000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

for (const target of ['page', 'context']) {
  for (const answer of ['dismiss', 'accept']) {
    test(
      `a real Chromium ${answer} reply is unconfirmed when its ${target} closes while pending`,
      { timeout: 15000 },
      async () => {
        const browser = await chromium.launch();
        const context = await browser.newContext();
        const page = await context.newPage();
        const ids = identity();
        const recorder = new SessionRecorder(ids);
        const replyStarted = Promise.withResolvers();
        const releaseReply = Promise.withResolvers();
        const replyFinished = Promise.withResolvers();
        const message = `close-during-${answer}-${target}`;
        const method = answer === 'accept' ? 'accept' : 'dismiss';
        let session;
        let evaluation = Promise.resolve();

        // Install this hook before BrowserSessionImpl's context listener. The
        // real Playwright Dialog is paused immediately before its real reply
        // RPC, allowing the page or context to close during the reply window.
        context.on('dialog', (dialog) => {
          if (dialog.message() !== message) return;
          const reply = dialog[method].bind(dialog);
          dialog[method] = async (...args) => {
            replyStarted.resolve();
            try {
              await releaseReply.promise;
              await reply(...args);
            } finally {
              replyFinished.resolve();
            }
          };
        });

        try {
          session = new BrowserSessionImpl(
            randomUUID(),
            { ...ids, mode: 'non_submitting' },
            context,
            page,
            randomUUID(),
            recorder,
          );
          if (answer === 'accept')
            recorder.answerDialogsWith(page, {
              kind: 'accept',
              canAccept: () => true,
            });
          evaluation = page
            .evaluate((text) => window.confirm(text), message)
            .catch(() => undefined);

          await within(replyStarted.promise, 'dialog reply to start');
          if (target === 'page')
            await within(page.close(), 'page to close during dialog reply');
          else
            await within(context.close(), 'context to close during dialog reply');
          releaseReply.resolve();
          await within(replyFinished.promise, 'dialog reply attempt to settle');
          await evaluation;
          // Let SessionRecorder finish the continuation after reply settles.
          await delay(0);

          assert.deepEqual(recorder.takeDialogs(page), [
            {
              type: 'confirm',
              message,
              outcome: 'dismissed',
              reason: DIALOG_REPLY_UNCONFIRMED_REASON,
            },
          ]);
        } finally {
          releaseReply.resolve();
          if (session) await session.close().catch(() => {});
          await browser.close().catch(() => {});
        }
      },
    );
  }
}
