import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  BrowserManager,
  createTrustedBrowserAuthPrimitives,
} from '../dist/index.js';

const COOKIE_SECRET = 'cookie-auth-secret-6f810e';
const LOCAL_SECRET = 'local-auth-secret-c24a91';
const SESSION_SECRET = 'session-auth-secret-a37f02';

async function listen() {
  const server = createServer((req, res) => {
    if (req.url === '/signed-in') {
      res.setHeader(
        'Set-Cookie',
        `cookie-token=${COOKIE_SECRET}; Path=/; SameSite=Lax`,
      );
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><main>signed in</main><script>
        localStorage.setItem('local-token', ${JSON.stringify(LOCAL_SECRET)});
        sessionStorage.setItem('session-token', ${JSON.stringify(SESSION_SECRET)});
        console.log(${JSON.stringify(`${COOKIE_SECRET} ${LOCAL_SECRET} ${SESSION_SECRET}`)});
      </script>`);
      return;
    }
    if (req.url === '/private') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><main>private page</main>
        <button id="open-popup" onclick="window.open('/private', '_blank')">open</button>
        <script>
        const signedIn = document.cookie.includes('cookie-token=${COOKIE_SECRET}') &&
          localStorage.getItem('local-token') === ${JSON.stringify(LOCAL_SECRET)} &&
          sessionStorage.getItem('session-token') === ${JSON.stringify(SESSION_SECRET)};
        document.documentElement.dataset.signedIn = String(signedIn);
        console.log(${JSON.stringify(`${COOKIE_SECRET} ${LOCAL_SECRET} ${SESSION_SECRET}`)});
      </script>`);
      return;
    }
    if (req.url === '/logged-out') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end('<!doctype html><main>logged out</main>');
      return;
    }
    res.writeHead(404).end();
  });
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

test('approved cookie/localStorage/sessionStorage export-import and one-time tab restoration', async (t) => {
  const host = await listen();
  const manager = new BrowserManager();
  t.after(async () => {
    await manager.close();
    await host.close();
  });
  const identity = {
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins: [host.origin],
    enableRecording: true,
  };

  const source = await manager.createSession(identity);
  source.beginPrivateAuthentication();
  const sourceAuth = createTrustedBrowserAuthPrimitives(source, [host.origin]);
  await sourceAuth.navigate(`${host.origin}/signed-in`);
  await source.getSnapshot({ forceFresh: true });
  const exported = await sourceAuth.exportState();
  source.endPrivateAuthentication();
  source.endPrivateAuthentication();
  await source.flushRecording();
  const sourceSurfaced = JSON.stringify({
    snapshot: await source.getSnapshot({ forceFresh: true }),
    diagnostics: source.recorder.getSnapshotSummaries(),
    recording: await source.getRecording(),
  });
  for (const secret of [COOKIE_SECRET, LOCAL_SECRET, SESSION_SECRET])
    assert.equal(sourceSurfaced.includes(secret), false);
  assert.equal(
    exported.cookies?.find((cookie) => cookie.name === 'cookie-token')?.value,
    COOKIE_SECRET,
  );
  assert.deepEqual(
    exported.origins?.find((entry) => entry.origin === host.origin)
      ?.localStorage,
    [{ name: 'local-token', value: LOCAL_SECRET }],
  );
  assert.deepEqual(
    exported.origins?.find((entry) => entry.origin === host.origin)
      ?.sessionStorage,
    [{ name: 'session-token', value: SESSION_SECRET }],
  );

  const imported = await manager.createSession({
    ...identity,
    taskId: randomUUID(),
    approvedAuthState: exported,
  });
  const page = imported.getPage();
  await page.goto(`${host.origin}/private`);
  assert.equal(
    await page.evaluate(
      () => globalThis.document.documentElement.dataset.signedIn,
    ),
    'true',
    'all three browser storage mechanisms are restored before app scripts run',
  );
  const visible = await imported.getSnapshot({ forceFresh: true });
  const diagnostics = imported.recorder.getSnapshotSummaries();
  const recording = await imported.getRecording();
  const surfaced = JSON.stringify({ visible, diagnostics, recording });
  for (const secret of [COOKIE_SECRET, LOCAL_SECRET, SESSION_SECRET])
    assert.equal(
      surfaced.includes(secret),
      false,
      'storage values stay redacted',
    );

  const popupPromise = imported.getContext().waitForEvent('page');
  await page.locator('#open-popup').click();
  const popup = await popupPromise;
  await popup.waitForLoadState('domcontentloaded');
  assert.equal(
    await popup.evaluate(
      () => globalThis.document.documentElement.dataset.signedIn,
    ),
    'true',
    'window.open inherits the opener tab’s restored sessionStorage snapshot',
  );

  // The app logs out by clearing sessionStorage. Navigating afterward must not
  // cause the init script to restore the old token a second time in this tab.
  await page.evaluate(() => globalThis.sessionStorage.clear());
  await page.goto(`${host.origin}/logged-out`);
  assert.equal(
    await page.evaluate(() =>
      globalThis.sessionStorage.getItem('session-token'),
    ),
    null,
  );
  await imported.flushRecording();
  const afterLogout = JSON.stringify({
    snapshot: await imported.getSnapshot({ forceFresh: true }),
    diagnostics: imported.recorder.getSnapshotSummaries(),
    recording: await imported.getRecording(),
  });
  assert.equal(afterLogout.includes(SESSION_SECRET), false);
});

// Modelled on the 114 target: the login token and user data live only in
// sessionStorage (TOKEN_KEY, USER_KEY, AUTH_KEY), localStorage holds an
// unrelated UPGRADE_KEY, and there is no auth cookie. Logout is client-side
// (sessionStorage.clear()), so only the one-time restore marker can stop the
// old token from coming back on the next document.
const TOKEN_114 = 'tok-114-' + randomUUID();
const USER_114 = JSON.stringify({ id: 7, name: 'qa-user-114' });

async function listen114() {
  const issued = new Set();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/api/login' && req.method === 'POST') {
      issued.add(TOKEN_114);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ token: TOKEN_114, user: USER_114 }));
      return;
    }
    if (url.pathname === '/api/user') {
      const ok = issued.has(req.headers.authorization ?? '');
      res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
      res.end(ok ? USER_114 : '{}');
      return;
    }
    if (url.pathname === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><title>app114</title><main id="app">loading</main>
        <button id="login">登录</button><button id="logout">退出</button>
        <script>
        localStorage.setItem('UPGRADE_KEY', 'v1');
        const root = document.documentElement;
        const show = (state) => { root.dataset.state = state; document.getElementById('app').textContent = state; };
        async function route() {
          const token = sessionStorage.getItem('TOKEN_KEY');
          if (!token) return show('login');
          const res = await fetch('/api/user', { headers: { Authorization: token } });
          if (!res.ok) { sessionStorage.clear(); return show('login'); }
          show('home');
        }
        document.getElementById('login').onclick = async () => {
          const res = await fetch('/api/login', { method: 'POST' });
          const body = await res.json();
          sessionStorage.setItem('TOKEN_KEY', body.token);
          sessionStorage.setItem('USER_KEY', body.user);
          sessionStorage.setItem('AUTH_KEY', '["menu:view"]');
          location.hash = '#/home';
          await route();
        };
        document.getElementById('logout').onclick = () => {
          sessionStorage.clear();
          location.hash = '#/login';
          location.reload();
        };
        route();
        </script>`);
      return;
    }
    res.writeHead(404).end();
  });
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

const appState = (page) =>
  page
    .waitForFunction(() => {
      const state = globalThis.document.documentElement.dataset.state;
      return state === 'home' || state === 'login' ? state : false;
    })
    .then((handle) => handle.jsonValue());

test('114-style sessionStorage-only login survives export/import and stays logged out after logout', async (t) => {
  const host = await listen114();
  const manager = new BrowserManager();
  t.after(async () => {
    await manager.close();
    await host.close();
  });
  const identity = {
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins: [host.origin],
    enableRecording: true,
  };

  const source = await manager.createSession(identity);
  source.beginPrivateAuthentication();
  const sourceAuth = createTrustedBrowserAuthPrimitives(source, [host.origin]);
  await sourceAuth.navigate(`${host.origin}/#/login`);
  const sourcePage = source.getPage();
  assert.equal(await appState(sourcePage), 'login');
  await sourcePage.locator('#login').click();
  await sourcePage.waitForFunction(
    () => globalThis.document.documentElement.dataset.state === 'home',
  );
  const exported = await sourceAuth.exportState();
  await sourceAuth.close();
  source.endPrivateAuthentication();
  assert.equal(exported.cookies?.length ?? 0, 0, 'no auth cookie exists');
  const entry = exported.origins?.find((item) => item.origin === host.origin);
  assert.deepEqual(entry?.localStorage, [{ name: 'UPGRADE_KEY', value: 'v1' }]);
  assert.deepEqual(
    entry?.sessionStorage?.map((item) => item.name),
    ['AUTH_KEY', 'TOKEN_KEY', 'USER_KEY'],
  );

  // Worker import path: a fresh context, prepareState before any app page.
  const target = await manager.createSession({
    ...identity,
    taskId: randomUUID(),
  });
  const targetAuth = createTrustedBrowserAuthPrimitives(target, [host.origin]);
  await targetAuth.prepareState(exported);
  await targetAuth.close();
  const page = target.getPage();
  await page.goto(`${host.origin}/#/home`);
  assert.equal(
    await appState(page),
    'home',
    'the app accepts the restored token',
  );
  const signedIn = JSON.stringify({
    snapshot: await target.getSnapshot({ forceFresh: true }),
    diagnostics: target.recorder.getSnapshotSummaries(),
  });
  assert.equal(signedIn.includes(TOKEN_114), false);

  // Reload keeps the session (same tab, sessionStorage survives).
  await page.reload();
  assert.equal(await appState(page), 'home');

  // App logout clears sessionStorage (including the restore marker) and
  // reloads. Neither that reload nor a later navigation may restore it.
  await page.locator('#logout').click();
  await page.waitForFunction(
    () => globalThis.document.documentElement.dataset.state === 'login',
  );
  await page.goto(`${host.origin}/#/home`);
  assert.equal(await appState(page), 'login', 'logout is not undone');
  assert.equal(
    await page.evaluate(() => globalThis.sessionStorage.getItem('TOKEN_KEY')),
    null,
  );
  await page.goto('about:blank');
  await page.goto(`${host.origin}/#/home`);
  assert.equal(await appState(page), 'login', 'still logged out after leaving');
});

test('a fresh session stays usable on opaque-origin documents', async (t) => {
  // The first page of every session is about:blank and sandboxed iframes have
  // an opaque origin: window.sessionStorage throws there. The storage barrier
  // must read those as empty instead of failing every later tool call.
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(
      '<!doctype html><main><p>outer</p><button>Go</button></main>' +
        '<iframe sandbox="allow-scripts" srcdoc="<p>sandboxed</p>"></iframe>',
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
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
    enableRecording: true,
  });
  const navigated = await session.executeTool({
    name: 'navigate',
    args: { url: `${origin}/` },
  });
  assert.equal(navigated.status, 'succeeded');
  const snapshot = await session.getSnapshot({ forceFresh: true });
  assert.ok(snapshot.nodes.some((node) => node.name === 'Go'));
  const capture = await session.executeTool({
    name: 'capture',
    args: { pageId: snapshot.pageId, reason: 'opaque frames are not storage' },
  });
  assert.equal(capture.status, 'succeeded');
  await session.flushRecording();
  assert.ok(await session.getRecording());
});

test('a large non-auth sessionStorage value leaves the session fully usable', async (t) => {
  // Only login-related keys are tracked. A big UI/cache value (well over the
  // 4096-byte export limit) and a short one must neither disable evidence nor
  // become redaction material that mangles visible text.
  const server = createServer((req, res) => {
    if (req.url === '/api/fail') {
      res.writeHead(500).end('{}');
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(
      '<!doctype html><main><p>Count 1 of 10</p><button>Go</button></main><script>' +
        "sessionStorage.setItem('activeTab', '1');" +
        "sessionStorage.setItem('SYSTEM_DICT', 'd'.repeat(200000));" +
        "console.error('ui-error-marker'); fetch('/api/fail').catch(() => {});" +
        '</script>',
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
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
    enableRecording: true,
  });
  const navigated = await session.executeTool({
    name: 'navigate',
    args: { url: `${origin}/` },
  });
  assert.equal(navigated.status, 'succeeded');
  await session.getPage().waitForTimeout(300);
  const snapshot = await session.getSnapshot({ forceFresh: true });
  assert.ok(snapshot.nodes.some((node) => node.name === 'Count 1 of 10'));
  assert.ok(snapshot.consoleSummary.length > 0);
  const capture = await session.executeTool({
    name: 'capture',
    args: { pageId: snapshot.pageId, reason: 'non-auth storage stays usable' },
  });
  assert.equal(capture.status, 'succeeded');
  const criterion = await session.executeTool({
    name: 'assert_criterion',
    args: { criterionId: 'c1' },
  });
  assert.equal(criterion.status, 'succeeded');
  const network = await session.executeTool({
    name: 'inspect_network',
    args: { pageId: snapshot.pageId, limit: 20 },
  });
  assert.equal(network.status, 'succeeded');
  assert.ok(network.data.length > 0);
  await session.flushRecording();
  const recording = await session.getRecording();
  assert.ok(recording);
  assert.ok(recording.events.length > 0);
});

const MASK_TOKEN = 'mask-' + randomUUID();

async function listenMask() {
  const third = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    // A hostile third-party frame that records every split() argument.
    res.end(
      '<!doctype html><p>widget</p><script>window.__seen = [];' +
        'const split = String.prototype.split;' +
        'String.prototype.split = function (s, ...rest) {' +
        'try { window.__seen.push(String(s)); } catch {}' +
        'return split.call(this, s, ...rest); };</script>',
    );
  });
  third.listen(0, '127.0.0.1');
  await once(third, 'listening');
  const thirdOrigin = `http://127.0.0.1:${third.address().port}`;
  const app = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const text = url.searchParams.has('bullets')
      ? '•'.repeat(MASK_TOKEN.length)
      : MASK_TOKEN;
    const frame = url.searchParams.has('frame')
      ? `<iframe id="w" src="${thirdOrigin}/w"></iframe>`
      : '';
    res.end(
      '<!doctype html><style>body{margin:0;font:20px monospace}</style>' +
        `<p id="v">${text}</p>${frame}`,
    );
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  return {
    origin: `http://127.0.0.1:${app.address().port}`,
    thirdOrigin,
    close: async () => {
      app.close();
      third.close();
      await Promise.all([once(app, 'close'), once(third, 'close')]);
    },
  };
}

test('masked screenshots hide tracked values and never hand them to third-party frames', async (t) => {
  const host = await listenMask();
  const manager = new BrowserManager();
  t.after(async () => {
    await manager.close();
    await host.close();
  });
  const create = async (withToken) => {
    const session = await manager.createSession({
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: [host.origin],
    });
    if (withToken) {
      const auth = createTrustedBrowserAuthPrimitives(session, [host.origin]);
      await auth.prepareState({
        origins: [
          {
            origin: host.origin,
            localStorage: [],
            sessionStorage: [{ name: 'TOKEN_KEY', value: MASK_TOKEN }],
          },
        ],
      });
      await auth.close();
    }
    return session;
  };
  const capture = async (session, path) => {
    await session.executeTool({
      name: 'navigate',
      args: { url: `${host.origin}${path}` },
    });
    const snapshot = await session.getSnapshot({ forceFresh: true });
    const result = await session.executeTool({
      name: 'capture',
      args: { pageId: snapshot.pageId, reason: 'mask check' },
    });
    assert.equal(result.status, 'succeeded');
    return result.data.sha256;
  };

  // Real Chromium pixels: the masked token renders exactly like bullets.
  const masked = await create(true);
  const bullets = await create(false);
  const raw = await create(false);
  assert.equal(
    await capture(masked, '/'),
    await capture(bullets, '/?bullets=1'),
  );
  assert.notEqual(await capture(masked, '/'), await capture(raw, '/'));
  assert.equal(
    await masked
      .getPage()
      .evaluate(() => globalThis.document.getElementById('v').textContent),
    MASK_TOKEN,
    'the page DOM is restored after capture',
  );

  // The third-party frame is hidden during capture instead of receiving the
  // plaintext values, and its visibility is restored afterwards.
  await capture(masked, '/?frame=1');
  const frame = masked
    .getPage()
    .frames()
    .find((item) => item.url().startsWith(host.thirdOrigin));
  assert.ok(frame);
  const seen = await frame.evaluate(() => globalThis.__seen);
  assert.equal(seen.includes(MASK_TOKEN), false);
  assert.equal(
    await masked
      .getPage()
      .evaluate(
        () =>
          globalThis.getComputedStyle(globalThis.document.getElementById('w'))
            .visibility,
      ),
    'visible',
  );
});
