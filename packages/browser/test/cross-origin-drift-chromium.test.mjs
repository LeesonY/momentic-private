// Real Chromium: P28 F3 execution-layer cross-origin drift guard & origin summary tests.
// Uses only local 127.0.0.1 HTTP servers on distinct ports (works under --network none).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateContract } from '@localqa/contracts';
import { BrowserManager, STABLE_REASON_CODES } from '../dist/index.js';

async function listen(handler) {
  const sockets = new Set();
  const server = createServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    port: address.port,
    close: async () => {
      server.closeAllConnections?.();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.close();
      await once(server, 'close');
    },
  };
}

function html(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html>${body}</html>`);
}

function target(snapshot, node) {
  return {
    snapshotId: snapshot.snapshotId,
    pageId: snapshot.pageId,
    nodeId: node.nodeId,
    frameId: node.frameId ?? 'main',
  };
}

function findNode(snapshot, role, name) {
  const node = snapshot.nodes.find((n) => n.role === role && n.name === name);
  assert.ok(node, `expected ${role} named "${name}"`);
  return node;
}

async function waitForUrl(page, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = page.url();
    if (predicate(current)) return current;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`timed out waiting for URL, last=${page.url()}`);
}

function assertCrossOriginDenied(result, expectedOrigin, forbiddenMarkers) {
  assert.equal(result.status, 'denied');
  assert.equal(result.reasonCode, STABLE_REASON_CODES.TARGET_NOT_ALLOWED);
  assert.deepEqual(result.evidenceRefs, []);
  assert.ok(
    result.data && typeof result.data === 'object',
    'denied result must return { reason, snapshot }',
  );
  assert.equal(typeof result.data.reason, 'string');
  assert.ok(
    result.data.reason.includes(expectedOrigin),
    `reason should include origin ${expectedOrigin}, got: ${result.data.reason}`,
  );
  assert.match(result.data.reason, /navigate/);

  const snap = result.data.snapshot;
  assert.equal(validateContract('BrowserSnapshot', snap).success, true);
  assert.equal(snap.displayUrl, expectedOrigin);
  assert.equal(snap.title, '');
  assert.equal(snap.responseStatus, null);
  assert.deepEqual(snap.nodes, []);
  assert.deepEqual(snap.networkSummary, []);
  assert.deepEqual(snap.consoleSummary, []);
  assert.equal(snap.redacted, true);

  const serialized = JSON.stringify(result);
  for (const marker of forbiddenMarkers) {
    assert.equal(
      serialized.includes(marker),
      false,
      `denied result must not leak cross-origin marker "${marker}"`,
    );
  }
}

test('script jump to cross-origin blocks observe/capture/click/getSnapshot with origin summary and allows navigate and switch_page recovery', async () => {
  const artifactsDir = mkdtempSync(join(tmpdir(), 'p28-f3-script-'));
  const forbidden = [
    'CROSS_SCRIPT_TITLE',
    'CROSS_SCRIPT_DOM_SECRET',
    'secret-vault',
    'CROSS_SCRIPT_QUERY_TOKEN',
    'Evil Secret Button',
  ];
  const hostB = await listen((_req, res) => {
    html(
      res,
      `<head><title>CROSS_SCRIPT_TITLE</title></head>
      <body>
        <h1>CROSS_SCRIPT_DOM_SECRET</h1>
        <button type="button">Evil Secret Button</button>
      </body>`,
    );
  });
  const hostA = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/popup-drift') {
      html(
        res,
        `<head><title>Allowed Popup</title></head>
        <body>
          <h1>ALLOWED_POPUP_MARKER</h1>
          <button type="button" id="popup-safe">Popup Safe</button>
        </body>`,
      );
      return;
    }
    html(
      res,
      `<head><title>Allowed Main</title></head>
      <body>
        <h1>ALLOWED_MAIN_MARKER</h1>
        <button type="button" id="safe-btn">Safe Action</button>
        <button type="button" id="jump-now" onclick="location.assign('${hostB.origin}/secret-vault?tok=CROSS_SCRIPT_QUERY_TOKEN')">Jump Now</button>
        <button type="button" id="open-popup" onclick="window.open('/popup-drift', '_blank')">Open Popup</button>
      </body>`,
    );
  });

  const manager = new BrowserManager();
  try {
    const session = await manager.createSession({
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: [hostA.origin],
      mode: 'non_submitting',
      artifactsDir,
    });
    const nav = await session.executeTool({
      name: 'navigate',
      args: { url: `${hostA.origin}/home` },
    });
    assert.equal(nav.status, 'succeeded');
    const safeBtn = findNode(nav.data, 'button', 'Safe Action');

    // 1A. Idle background script jump (setTimeout -> location.assign) after observation succeeded.
    await session.getPage().evaluate((dest) => {
      setTimeout(() => globalThis.location.assign(dest), 30);
    }, `${hostB.origin}/secret-vault?tok=CROSS_SCRIPT_QUERY_TOKEN`);
    await waitForUrl(session.getPage(), (u) => u.startsWith(hostB.origin));

    // Next observe, capture, click, scroll, inspect_network must all be denied with origin summary only.
    const obsDenied = await session.executeTool({ name: 'observe', args: {} });
    assertCrossOriginDenied(obsDenied, hostB.origin, forbidden);

    const capDenied = await session.executeTool({
      name: 'capture',
      args: { pageId: session.activePageId, reason: 'post-drift' },
    });
    assertCrossOriginDenied(capDenied, hostB.origin, forbidden);

    const clickDenied = await session.executeTool({
      name: 'click',
      args: { target: target(nav.data, safeBtn) },
    });
    assertCrossOriginDenied(clickDenied, hostB.origin, forbidden);

    const scrollDenied = await session.executeTool({
      name: 'scroll',
      args: { pageId: session.activePageId, direction: 'down', pixels: 120 },
    });
    assertCrossOriginDenied(scrollDenied, hostB.origin, forbidden);

    const netDenied = await session.executeTool({
      name: 'inspect_network',
      args: { pageId: session.activePageId, limit: 10 },
    });
    assertCrossOriginDenied(netDenied, hostB.origin, forbidden);

    // Direct session entrypoints must not bypass the guard either.
    const directSnap = await session.getSnapshot({ forceFresh: true });
    assert.equal(directSnap.displayUrl, hostB.origin);
    assert.equal(directSnap.title, '');
    assert.deepEqual(directSnap.nodes, []);
    for (const marker of forbidden) {
      assert.equal(JSON.stringify(directSnap).includes(marker), false);
    }
    await assert.rejects(
      () => session.captureScreenshot(),
      (err) => err?.code === STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
    );

    // Recovery 1: navigate back to allowed origin succeeds and restores full observation.
    const recovered = await session.executeTool({
      name: 'navigate',
      args: { url: `${hostA.origin}/home` },
    });
    assert.equal(recovered.status, 'succeeded');
    assert.equal(recovered.data.title, 'Allowed Main');
    assert.ok(JSON.stringify(recovered.data).includes('ALLOWED_MAIN_MARKER'));

    // 1B. In-action script jump (button onclick -> location.assign) is denied immediately by post-action guard.
    const jumpNowBtn = findNode(recovered.data, 'button', 'Jump Now');
    const jumpClickDenied = await session.executeTool({
      name: 'click',
      args: { target: target(recovered.data, jumpNowBtn) },
    });
    assertCrossOriginDenied(jumpClickDenied, hostB.origin, forbidden);

    // Recover again, then test Recovery 2: switch_page back to allowed main tab after popup drifts via setTimeout.
    const recovered2 = await session.executeTool({
      name: 'navigate',
      args: { url: `${hostA.origin}/home` },
    });
    assert.equal(recovered2.status, 'succeeded');
    const mainPageId = recovered2.data.pageId;

    const openPopupBtn = findNode(recovered2.data, 'button', 'Open Popup');
    const afterOpen = await session.executeTool({
      name: 'click',
      args: { target: target(recovered2.data, openPopupBtn) },
    });
    assert.equal(afterOpen.status, 'succeeded');
    const popupSummary = afterOpen.data.openPages?.find(
      (p) => p.pageId !== mainPageId && p.switchable,
    );
    assert.ok(popupSummary, 'expected switchable popup tab');

    const switchedToPopup = await session.executeTool({
      name: 'switch_page',
      args: { pageId: popupSummary.pageId },
    });
    assert.equal(switchedToPopup.status, 'succeeded');
    await session.getPage().evaluate((dest) => {
      setTimeout(() => globalThis.location.assign(dest), 30);
    }, `${hostB.origin}/secret-vault?tok=CROSS_SCRIPT_QUERY_TOKEN`);
    await waitForUrl(session.getPage(), (u) => u.startsWith(hostB.origin));

    const popupObsDenied = await session.executeTool({
      name: 'observe',
      args: {},
    });
    assertCrossOriginDenied(popupObsDenied, hostB.origin, forbidden);
    const mainInOpenPages = popupObsDenied.data.snapshot.openPages?.find(
      (p) => p.pageId === mainPageId,
    );
    assert.equal(mainInOpenPages?.switchable, true);

    const switchedBack = await session.executeTool({
      name: 'switch_page',
      args: { pageId: mainPageId },
    });
    assert.equal(switchedBack.status, 'succeeded');
    assert.equal(switchedBack.data.pageId, mainPageId);
    assert.ok(
      JSON.stringify(switchedBack.data).includes('ALLOWED_MAIN_MARKER'),
    );
  } finally {
    await manager.close();
    await hostA.close();
    await hostB.close();
    rmSync(artifactsDir, { recursive: true, force: true });
  }
});

test('HTTP 302 redirect to cross-origin via navigate and via in-page link click denies with origin summary and zero DOM leakage', async () => {
  const artifactsDir = mkdtempSync(join(tmpdir(), 'p28-f3-302-'));
  const forbidden = [
    'CROSS_302_TITLE',
    'CROSS_302_SECRET_DOM',
    'redirected-vault',
    'CROSS_302_QUERY',
  ];
  const hostB = await listen((_req, res) => {
    html(
      res,
      `<head><title>CROSS_302_TITLE</title></head>
      <body><h1>CROSS_302_SECRET_DOM</h1></body>`,
    );
  });
  const hostA = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/redir-302') {
      res.writeHead(302, {
        Location: `${hostB.origin}/redirected-vault?k=CROSS_302_QUERY`,
      });
      res.end();
      return;
    }
    html(
      res,
      `<head><title>Redirect Entry</title></head>
      <body>
        <h1>ALLOWED_REDIRECT_ENTRY</h1>
        <a href="/redir-302">Follow 302 Link</a>
      </body>`,
    );
  });

  const manager = new BrowserManager();
  try {
    const session = await manager.createSession({
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: [hostA.origin],
      mode: 'non_submitting',
      artifactsDir,
    });

    // 1. Direct navigate hitting HTTP 302 to cross-origin
    const navRedir = await session.executeTool({
      name: 'navigate',
      args: { url: `${hostA.origin}/redir-302` },
    });
    assertCrossOriginDenied(navRedir, hostB.origin, forbidden);

    const obsAfterNavRedir = await session.executeTool({
      name: 'observe',
      args: {},
    });
    assertCrossOriginDenied(obsAfterNavRedir, hostB.origin, forbidden);

    // 2. Navigate back to allowed entry page, then click same-origin link that 302-redirects to cross-origin
    const entry = await session.executeTool({
      name: 'navigate',
      args: { url: `${hostA.origin}/entry` },
    });
    assert.equal(entry.status, 'succeeded');
    const link = findNode(entry.data, 'link', 'Follow 302 Link');
    const clickRedir = await session.executeTool({
      name: 'click',
      args: { target: target(entry.data, link) },
    });
    assertCrossOriginDenied(clickRedir, hostB.origin, forbidden);

    const obsAfterClickRedir = await session.executeTool({
      name: 'observe',
      args: {},
    });
    assertCrossOriginDenied(obsAfterClickRedir, hostB.origin, forbidden);

    const capAfterClickRedir = await session.executeTool({
      name: 'capture',
      args: { pageId: session.activePageId, reason: 'blocked' },
    });
    assertCrossOriginDenied(capAfterClickRedir, hostB.origin, forbidden);

    // Escape back to allowed origin works cleanly.
    const back = await session.executeTool({
      name: 'navigate',
      args: { url: `${hostA.origin}/entry` },
    });
    assert.equal(back.status, 'succeeded');
    assert.ok(JSON.stringify(back.data).includes('ALLOWED_REDIRECT_ENTRY'));
  } finally {
    await manager.close();
    await hostA.close();
    await hostB.close();
    rmSync(artifactsDir, { recursive: true, force: true });
  }
});

test('form submission to cross-origin (direct cross-origin form action and POST 303 bounce) denies with origin summary and zero DOM leakage', async () => {
  const artifactsDir = mkdtempSync(join(tmpdir(), 'p28-f3-form-'));
  const forbidden = [
    'CROSS_FORM_TITLE',
    'CROSS_FORM_SECRET_DOM',
    'form-secret-target',
    'FORM_SECRET_QUERY',
  ];
  const hostB = await listen((_req, res) => {
    html(
      res,
      `<head><title>CROSS_FORM_TITLE</title></head>
      <body><h1>CROSS_FORM_SECRET_DOM</h1></body>`,
    );
  });
  const hostA = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/bounce-post' && req.method === 'POST') {
      res.writeHead(303, {
        Location: `${hostB.origin}/form-secret-target?q=FORM_SECRET_QUERY`,
      });
      res.end();
      return;
    }
    html(
      res,
      `<head><title>Form Page</title></head>
      <body>
        <h1>ALLOWED_FORM_PAGE</h1>
        <form id="cross-form" method="POST" action="${hostB.origin}/form-secret-target?q=FORM_SECRET_QUERY">
          <input type="hidden" name="item" value="alpha" />
        </form>
        <button type="button" id="submit-cross-form" onclick="document.getElementById('cross-form').submit()">Submit External Form</button>
        <form id="bounce-form" method="POST" action="/bounce-post">
          <input type="text" name="note" value="hello" />
          <button type="submit" id="submit-bounce-form">Submit Bounce Form</button>
        </form>
      </body>`,
    );
  });

  const manager = new BrowserManager();
  try {
    const session = await manager.createSession({
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: [hostA.origin],
      mode: 'full',
      artifactsDir,
    });

    // 1. Direct <form action="http://cross-origin/..."> submission
    const page1 = await session.executeTool({
      name: 'navigate',
      args: { url: `${hostA.origin}/forms` },
    });
    assert.equal(page1.status, 'succeeded');
    const extBtn = findNode(page1.data, 'button', 'Submit External Form');
    const extRes = await session.executeTool({
      name: 'click',
      args: { target: target(page1.data, extBtn) },
    });
    assertCrossOriginDenied(extRes, hostB.origin, forbidden);

    const obs1 = await session.executeTool({ name: 'observe', args: {} });
    assertCrossOriginDenied(obs1, hostB.origin, forbidden);

    // 2. Recover and test same-origin POST form that 303-redirects to cross-origin
    const page2 = await session.executeTool({
      name: 'navigate',
      args: { url: `${hostA.origin}/forms` },
    });
    assert.equal(page2.status, 'succeeded');
    const bounceBtn = findNode(page2.data, 'button', 'Submit Bounce Form');
    const bounceRes = await session.executeTool({
      name: 'click',
      args: { target: target(page2.data, bounceBtn) },
    });
    assertCrossOriginDenied(bounceRes, hostB.origin, forbidden);

    const obs2 = await session.executeTool({ name: 'observe', args: {} });
    assertCrossOriginDenied(obs2, hostB.origin, forbidden);

    const recovered = await session.executeTool({
      name: 'navigate',
      args: { url: `${hostA.origin}/forms` },
    });
    assert.equal(recovered.status, 'succeeded');
    assert.ok(JSON.stringify(recovered.data).includes('ALLOWED_FORM_PAGE'));
  } finally {
    await manager.close();
    await hostA.close();
    await hostB.close();
    rmSync(artifactsDir, { recursive: true, force: true });
  }
});

test('allowed-scope multi-origin/port jumps and about:blank/data: transitional pages remain completely unaffected', async () => {
  const artifactsDir = mkdtempSync(join(tmpdir(), 'p28-f3-allowed-'));
  const hostDisallowed = await listen((_req, res) => {
    html(
      res,
      `<head><title>DISALLOWED_PORT_TITLE</title></head><body><h1>DISALLOWED_PORT_SECRET</h1></body>`,
    );
  });
  const hostAllowed2 = await listen((_req, res) => {
    html(
      res,
      `<head><title>Allowed Port 2</title></head>
      <body>
        <h1>ALLOWED_PORT_2_MARKER</h1>
        <button type="button" onclick="location.assign('${hostDisallowed.origin}/out')">Leave Scope</button>
      </body>`,
    );
  });
  const hostAllowed1 = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/sub/path') {
      html(
        res,
        `<head><title>Allowed Subpath</title></head>
        <body>
          <h1>ALLOWED_SUBPATH_MARKER</h1>
          <a href="${hostAllowed2.origin}/portal">Go Allowed Port 2</a>
        </body>`,
      );
      return;
    }
    html(
      res,
      `<head><title>Allowed Port 1</title></head>
      <body>
        <h1>ALLOWED_PORT_1_MARKER</h1>
        <button type="button" onclick="location.assign('/sub/path?ok=1')">Go Subpath</button>
      </body>`,
    );
  });

  const manager = new BrowserManager();
  try {
    const session = await manager.createSession({
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: [hostAllowed1.origin, hostAllowed2.origin],
      mode: 'non_submitting',
      artifactsDir,
    });

    // Initial about:blank transitional page: observe & capture succeed
    const blankObs = await session.executeTool({ name: 'observe', args: {} });
    assert.equal(blankObs.status, 'succeeded');
    assert.equal(blankObs.data.displayUrl, 'about:blank');

    const blankCap = await session.executeTool({
      name: 'capture',
      args: { pageId: session.activePageId, reason: 'blank' },
    });
    assert.equal(blankCap.status, 'succeeded');

    // data: transitional page stays allowed per existing rules
    await session
      .getPage()
      .goto('data:text/html,<title>DataDoc</title><h1>DATA_OK</h1>');
    const dataObs = await session.executeTool({ name: 'observe', args: {} });
    assert.equal(dataObs.status, 'succeeded');
    assert.equal(dataObs.data.title, 'DataDoc');

    // Navigate to hostAllowed1 -> click to subpath -> click link to hostAllowed2 (second allowed port)
    const p1 = await session.executeTool({
      name: 'navigate',
      args: { url: `${hostAllowed1.origin}/start` },
    });
    assert.equal(p1.status, 'succeeded');
    assert.ok(JSON.stringify(p1.data).includes('ALLOWED_PORT_1_MARKER'));

    const subBtn = findNode(p1.data, 'button', 'Go Subpath');
    const pSub = await session.executeTool({
      name: 'click',
      args: { target: target(p1.data, subBtn) },
    });
    assert.equal(pSub.status, 'succeeded');
    assert.ok(JSON.stringify(pSub.data).includes('ALLOWED_SUBPATH_MARKER'));

    const port2Link = findNode(pSub.data, 'link', 'Go Allowed Port 2');
    const p2 = await session.executeTool({
      name: 'click',
      args: { target: target(pSub.data, port2Link) },
    });
    assert.equal(p2.status, 'succeeded');
    assert.equal(p2.data.title, 'Allowed Port 2');
    assert.ok(JSON.stringify(p2.data).includes('ALLOWED_PORT_2_MARKER'));

    const capAllowed2 = await session.executeTool({
      name: 'capture',
      args: { pageId: session.activePageId, reason: 'allowed-port-2' },
    });
    assert.equal(capAllowed2.status, 'succeeded');

    // Jumping to an unlisted 3rd port IS still blocked!
    const leaveBtn = findNode(p2.data, 'button', 'Leave Scope');
    const deniedPort3 = await session.executeTool({
      name: 'click',
      args: { target: target(p2.data, leaveBtn) },
    });
    assertCrossOriginDenied(deniedPort3, hostDisallowed.origin, [
      'DISALLOWED_PORT_TITLE',
      'DISALLOWED_PORT_SECRET',
    ]);
  } finally {
    await manager.close();
    await hostAllowed1.close();
    await hostAllowed2.close();
    await hostDisallowed.close();
    rmSync(artifactsDir, { recursive: true, force: true });
  }
});

test('SSO private authentication phase on external IdP origin works without interference and resumes protection after endPrivateAuthentication', async () => {
  const artifactsDir = mkdtempSync(join(tmpdir(), 'p28-f3-sso-'));
  let appHost;
  const ssoHost = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/oauth/authorize' && req.method === 'POST') {
      res.writeHead(302, {
        'Set-Cookie': 'sso_ok=1; Path=/',
        Location: `${appHost.origin}/callback?code=sso_ticket_ok`,
      });
      res.end();
      return;
    }
    html(
      res,
      `<head><title>External SSO IdP</title></head>
      <body>
        <h1>SSO_IDP_LOGIN_FORM</h1>
        <form method="POST" action="/oauth/authorize">
          <input id="sso-user" name="user" aria-label="SSO Account" />
          <button id="sso-submit" type="submit">SSO Sign In</button>
        </form>
      </body>`,
    );
  });
  appHost = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/sso-start') {
      res.writeHead(302, {
        Location: `${ssoHost.origin}/oauth/login`,
      });
      res.end();
      return;
    }
    if (url.pathname === '/callback') {
      html(
        res,
        `<head><title>App Signed In</title></head>
        <body>
          <h1>APP_DASHBOARD_SIGNED_IN</h1>
          <a href="/sso-start">Re-open SSO</a>
        </body>`,
      );
      return;
    }
    html(
      res,
      `<head><title>App Home</title></head><body><h1>APP_HOME</h1></body>`,
    );
  });

  const manager = new BrowserManager();
  try {
    const session = await manager.createSession({
      projectId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      allowedOrigins: [appHost.origin],
      mode: 'non_submitting',
      artifactsDir,
    });

    // Enter private authentication (SSO) phase.
    session.beginPrivateAuthentication();

    // Navigating to allowed /sso-start redirects to external ssoHost: must succeed during private auth!
    const navSso = await session.executeTool({
      name: 'navigate',
      args: { url: `${appHost.origin}/sso-start` },
    });
    assert.equal(navSso.status, 'succeeded');
    assert.ok(navSso.data.displayUrl.startsWith(ssoHost.origin));
    assert.equal(navSso.data.title, 'External SSO IdP');
    assert.ok(JSON.stringify(navSso.data).includes('SSO_IDP_LOGIN_FORM'));

    // Both direct getSnapshot() and executor observe() work on external SSO origin during private auth.
    const directSsoSnap = await session.getSnapshot({ forceFresh: true });
    assert.equal(directSsoSnap.title, 'External SSO IdP');
    assert.ok(JSON.stringify(directSsoSnap).includes('SSO_IDP_LOGIN_FORM'));

    const obsSso = await session.executeTool({ name: 'observe', args: {} });
    assert.equal(obsSso.status, 'succeeded');
    assert.equal(obsSso.data.title, 'External SSO IdP');

    // Complete SSO login on external IdP (same primitives used by private auth) -> redirects back to appHost.
    const page = session.getPage();
    await page.locator('#sso-user').fill('qa_sso_user');
    await Promise.all([
      page.waitForURL((u) => u.href.startsWith(`${appHost.origin}/callback`), {
        waitUntil: 'domcontentloaded',
      }),
      page.locator('#sso-submit').click(),
    ]);

    const callbackSnap = await session.getSnapshot({ forceFresh: true });
    assert.equal(callbackSnap.title, 'App Signed In');
    assert.ok(JSON.stringify(callbackSnap).includes('APP_DASHBOARD_SIGNED_IN'));

    // End private authentication: allowed app works, and any subsequent jump back to external ssoHost is blocked!
    session.endPrivateAuthentication();

    const postAuthObs = await session.executeTool({
      name: 'observe',
      args: {},
    });
    assert.equal(postAuthObs.status, 'succeeded');
    assert.ok(
      JSON.stringify(postAuthObs.data).includes('APP_DASHBOARD_SIGNED_IN'),
    );

    const reopenLink = findNode(postAuthObs.data, 'link', 'Re-open SSO');
    const postAuthDrift = await session.executeTool({
      name: 'click',
      args: { target: target(postAuthObs.data, reopenLink) },
    });
    assertCrossOriginDenied(postAuthDrift, ssoHost.origin, [
      'External SSO IdP',
      'SSO_IDP_LOGIN_FORM',
      'oauth/login',
    ]);

    const postAuthCap = await session.executeTool({
      name: 'capture',
      args: { pageId: session.activePageId, reason: 'post-auth-sso' },
    });
    assertCrossOriginDenied(postAuthCap, ssoHost.origin, [
      'External SSO IdP',
      'SSO_IDP_LOGIN_FORM',
    ]);
  } finally {
    await manager.close();
    await appHost.close();
    await ssoHost.close();
    rmSync(artifactsDir, { recursive: true, force: true });
  }
});
