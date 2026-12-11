import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { test } from 'node:test';
import {
  BrowserManager,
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

test('an intranet application keeps working in the page that private sign-in loaded', async (t) => {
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
  // The check applies to private addresses; loopback would not exercise it.
  const host = Object.values(networkInterfaces())
    .flat()
    .find((entry) => entry.family === 'IPv4' && !entry.internal)?.address;
  if (!host) return t.skip('no private IPv4 address on this machine');
  server.listen(0, host);
  await once(server, 'listening');
  const origin = `http://${host}:${server.address().port}`;
  const manager = new BrowserManager();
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

  assert.deepEqual(
    await session.getPage().evaluate(() => globalThis.openMenu()),
    {
      chunk: 'assets',
      api: { total: 209 },
      style: 'loaded',
    },
  );
});
