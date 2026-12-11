import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';
import {
  BrowserManager,
  chromiumLaunchOptions,
  createTrustedBrowserAuthPrimitives,
} from '../dist/index.js';

// The menu route of a single-page application: its chunk, its style and its
// API call are requested only after sign-in, without loading a new document.
const LOGIN_HTML = `<!doctype html><meta charset="utf-8"><title>login</title>
<main>signed in</main><script>
globalThis.openMenu = async () => {
  history.pushState({}, '', '/assets');
  const chunk = await import('/chunk.js').then((m) => m.name, String);
  const api = await fetch('/api/list').then((r) => r.json(), String);
  const style = await new Promise((resolve) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.crossOrigin = '';
    link.href = '/chunk.css';
    link.onload = () => resolve('loaded');
    link.onerror = () => resolve('failed');
    document.head.append(link);
  });
  return { chunk, api, style };
};
</script>`;

async function openMenuAfterSignIn(t, launchOptions) {
  const bodies = {
    '/login': ['text/html; charset=utf-8', LOGIN_HTML],
    '/chunk.js': ['text/javascript', "export const name = 'assets';"],
    '/chunk.css': ['text/css', 'main { color: red }'],
    '/api/list': ['application/json', '{"total":209}'],
  };
  const server = createServer((req, res) => {
    const [type, body] = bodies[req.url] ?? [];
    if (!type) return res.writeHead(404).end();
    res.setHeader('Content-Type', type);
    res.end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  // 0.0.0.0 reaches loopback but, unlike 127.0.0.1, is not a secure context.
  // That is what an intranet address looks like, and it needs no network.
  const origin = `http://0.0.0.0:${server.address().port}`;
  const manager = new BrowserManager({
    launchBrowser: () => chromium.launch(launchOptions),
  });
  t.after(async () => {
    await manager.close();
    server.close();
    await once(server, 'close');
  });

  const session = await manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins: [origin],
  });
  session.beginPrivateAuthentication();
  const auth = createTrustedBrowserAuthPrimitives(session, [origin]);
  await auth.navigate(`${origin}/login`);
  await auth.close();
  session.endPrivateAuthentication();
  return session.getPage().evaluate(() => globalThis.openMenu());
}

test('an intranet application keeps working in the page that private sign-in loaded', async (t) => {
  assert.deepEqual(await openMenuAfterSignIn(t, chromiumLaunchOptions()), {
    chunk: 'assets',
    api: { total: 209 },
    style: 'loaded',
  });
});

test('without our launch arguments Chromium blocks that page (control)', async (t) => {
  const result = await openMenuAfterSignIn(t, {
    ...chromiumLaunchOptions(),
    args: [],
  });
  assert.match(String(result.api), /Failed to fetch/);
  assert.equal(result.style, 'failed');
});
