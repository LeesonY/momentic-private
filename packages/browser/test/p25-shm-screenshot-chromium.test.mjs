import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { BrowserManager } from '../dist/index.js';

test('P25: oversized full-page capture degrades to viewport and launch uses /dev/shm', async (t) => {
  const manager = new BrowserManager();
  t.after(async () => manager.close());

  const session = await manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins: ['http://fixture.example.test'],
    mode: 'non_submitting',
  });
  t.after(async () => session.close());

  const page = session.getPage();
  await page.setContent(`<!doctype html>
    <html><head><style>html,body{margin:0}#tall{height:24000px;background:linear-gradient(red,blue)}</style></head>
    <body><main id="tall">P25 tall screenshot fixture</main></body></html>`);
  const artifact = await session.captureScreenshot({ fullPage: true });
  assert.equal(artifact.status, 'degraded');
  assert.match(artifact.error ?? '', /FULL_PAGE_SCREENSHOT_DOWNGRADED/);
  assert.ok(artifact.bytes !== null && artifact.bytes > 0);

  const browser = page.context().browser();
  const browserPid = browser?.process()?.pid;
  assert.ok(browserPid, 'Playwright must expose the Chromium process');
  const commandLine = (
    await readFile(`/proc/${browserPid}/cmdline`, 'utf8')
  ).replaceAll('\0', ' ');
  assert.doesNotMatch(commandLine, /--disable-dev-shm-usage/);
});
