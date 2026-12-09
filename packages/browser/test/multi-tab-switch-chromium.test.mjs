// Real Chromium: P20 multi-tab visibility, policy-gated switch_page, close
// fallback to opener, cross-origin redaction/TOCTOU blocking, per-tab
// responseStatus isolation, and dialog/rrweb recording compatibility.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

const FIXTURE_PUBLIC = new URL('../../test-fixture/public/', import.meta.url);

function loadFixture(name) {
  return readFileSync(new URL(name, FIXTURE_PUBLIC), 'utf8');
}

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
    close: async () => {
      server.closeAllConnections?.();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.close();
      await once(server, 'close');
    },
  };
}

async function createTestSession(manager, allowedOrigins, extra = {}) {
  return manager.createSession({
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    allowedOrigins,
    mode: 'non_submitting',
    ...extra,
  });
}

function target(snapshot, node) {
  return {
    snapshotId: snapshot.snapshotId,
    pageId: snapshot.pageId,
    nodeId: node.nodeId,
    frameId: node.frameId ?? 'main',
  };
}

function serveFix06(req, res) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const files = {
    '/fix-06-frames.html': ['text/html; charset=utf-8', 'fix-06-frames.html'],
    '/fix-06-popup.html': ['text/html; charset=utf-8', 'fix-06-popup.html'],
    '/fix-06-same-origin-frame.html': [
      'text/html; charset=utf-8',
      'fix-06-same-origin-frame.html',
    ],
    '/fix-06-mock-cross-origin-frame.html': [
      'text/html; charset=utf-8',
      'fix-06-mock-cross-origin-frame.html',
    ],
    '/style.css': ['text/css; charset=utf-8', 'style.css'],
  };
  const entry = files[url.pathname];
  if (!entry) return false;
  res.writeHead(200, { 'Content-Type': entry[0] });
  res.end(loadFixture(entry[1]));
  return true;
}

test('target=_blank and window.open() on FIX-06 expose openPages summaries, switch_page operates on new tab, and switches back to original tab', async () => {
  const host = await listen((req, res) => {
    if (serveFix06(req, res)) return;
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/no-close-host') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>No-Close Host</title></head><body>
        <main>
          <h1>Original Tab Host</h1>
          <a href="/no-close-detail" target="_blank" data-testid="link-detail">Open Detail Tab</a>
          <button type="button" id="ping-btn" onclick="document.getElementById('ping-out').textContent='orig-clicked'">Ping Original</button>
          <p id="ping-out">idle</p>
        </main>
      </body></html>`);
      return;
    }
    if (url.pathname === '/no-close-detail') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Detail Without Close</title></head><body>
        <main><h1>Detail Tab Content</h1></main>
      </body></html>`);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  const manager = new BrowserManager();
  try {
    const browser = await createTestSession(manager, [host.origin]);
    try {
      // 1. Single tab omits openPages.
      const nav = await browser.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/fix-06-frames.html` },
      });
      assert.equal(nav.status, 'succeeded');
      assert.equal(nav.data.openPages, undefined);
      const tab1Id = nav.data.pageId;

      // 2. target="_blank" opens Tab 2 and marks openedByAction: true.
      const openBlankBtn = nav.data.nodes.find(
        (n) => n.nodeId === 'testid_btn-open-popup',
      );
      assert.ok(openBlankBtn, 'expected btn-open-popup');
      const afterBlank = await browser.executeTool({
        name: 'click',
        args: { target: target(nav.data, openBlankBtn) },
      });
      assert.equal(afterBlank.status, 'succeeded');
      assert.equal(browser.activePageId, tab1Id);
      assert.ok(Array.isArray(afterBlank.data.openPages));
      assert.equal(afterBlank.data.openPages.length, 2);

      const tab1Summary = afterBlank.data.openPages[0];
      const tab2Summary = afterBlank.data.openPages[1];
      assert.equal(tab1Summary.pageId, tab1Id);
      assert.equal(tab1Summary.active, true);
      assert.equal(tab1Summary.openedByAction, false);
      assert.equal(tab1Summary.sameOrigin, true);
      assert.equal(tab1Summary.switchable, true);

      assert.notEqual(tab2Summary.pageId, tab1Id);
      assert.equal(tab2Summary.active, false);
      assert.equal(tab2Summary.openedByAction, true);
      assert.equal(tab2Summary.sameOrigin, true);
      assert.equal(tab2Summary.switchable, true);
      assert.equal(tab2Summary.displayUrl, `${host.origin}/fix-06-popup.html`);
      assert.equal(tab2Summary.title, 'FIX-06: Popup Window Target');
      const tab2Id = tab2Summary.pageId;

      // 3. Subsequent observe clears openedByAction.
      const observed = await browser.executeTool({
        name: 'observe',
        args: { pageId: tab1Id },
      });
      assert.equal(observed.status, 'succeeded');
      assert.equal(observed.data.openPages?.length, 2);
      assert.ok(
        observed.data.openPages.every((p) => p.openedByAction === false),
      );

      // 4. window.open() opens Tab 3 and marks only Tab 3 as openedByAction: true.
      const openWinBtn = observed.data.nodes.find(
        (n) => n.nodeId === 'testid_btn-open-popup-window-open',
      );
      assert.ok(openWinBtn, 'expected btn-open-popup-window-open');
      const afterWinOpen = await browser.executeTool({
        name: 'click',
        args: { target: target(observed.data, openWinBtn) },
      });
      assert.equal(afterWinOpen.status, 'succeeded');
      assert.equal(afterWinOpen.data.openPages?.length, 3);
      const tab3Summary = afterWinOpen.data.openPages[2];
      assert.equal(tab3Summary.openedByAction, true);
      assert.equal(tab3Summary.sameOrigin, true);
      assert.equal(tab3Summary.switchable, true);
      assert.equal(
        tab3Summary.displayUrl,
        `${host.origin}/fix-06-popup.html?source=window-open`,
      );
      assert.equal(tab3Summary.title, 'FIX-06: Popup Window Target');
      assert.equal(afterWinOpen.data.openPages[0].openedByAction, false);
      assert.equal(afterWinOpen.data.openPages[1].openedByAction, false);

      // 5. switch_page(tab2Id) switches active page and operates inside popup.
      const switched = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: tab2Id },
      });
      assert.equal(switched.status, 'succeeded');
      assert.equal(browser.activePageId, tab2Id);
      assert.equal(switched.data.pageId, tab2Id);
      assert.equal(
        switched.data.displayUrl,
        `${host.origin}/fix-06-popup.html`,
      );
      assert.equal(
        switched.data.openPages?.find((p) => p.pageId === tab2Id)?.active,
        true,
      );
      assert.equal(
        switched.data.openPages?.find((p) => p.pageId === tab1Id)?.active,
        false,
      );

      const noteInput = switched.data.nodes.find(
        (n) => n.nodeId === 'testid_popup-note-input',
      );
      assert.ok(noteInput, 'expected popup-note-input on switched tab');
      const typed = await browser.executeTool({
        name: 'type_text',
        args: {
          target: target(switched.data, noteInput),
          text: 'p20-verified',
        },
      });
      assert.equal(typed.status, 'succeeded');

      const applyBtn = typed.data.nodes.find(
        (n) => n.nodeId === 'testid_btn-popup-apply',
      );
      assert.ok(applyBtn, 'expected btn-popup-apply on switched tab');
      const applied = await browser.executeTool({
        name: 'click',
        args: { target: target(typed.data, applyBtn) },
      });
      assert.equal(applied.status, 'succeeded');
      assert.ok(
        applied.data.nodes.some((n) =>
          n.text.includes('Popup note applied: p20-verified'),
        ),
        'popup click action should update popup DOM',
      );

      const obsPopup = await browser.executeTool({
        name: 'observe',
        args: {},
      });
      assert.equal(obsPopup.status, 'succeeded');
      assert.equal(obsPopup.data.pageId, tab2Id);

      // 6. Switch back to original tab and also verify round-trip on a no-close target=_blank tab.
      const backToTab1 = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: tab1Id },
      });
      assert.equal(backToTab1.status, 'succeeded');
      assert.equal(browser.activePageId, tab1Id);
      assert.equal(backToTab1.data.pageId, tab1Id);

      const navHost = await browser.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/no-close-host` },
      });
      assert.equal(navHost.status, 'succeeded');
      const detailLink = navHost.data.nodes.find(
        (n) => n.nodeId === 'testid_link-detail',
      );
      assert.ok(detailLink);
      const openedDetail = await browser.executeTool({
        name: 'click',
        args: { target: target(navHost.data, detailLink) },
      });
      const detailTab = openedDetail.data.openPages?.find(
        (p) => p.openedByAction,
      );
      assert.ok(detailTab);
      const onDetail = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: detailTab.pageId },
      });
      assert.equal(onDetail.status, 'succeeded');
      assert.ok(
        onDetail.data.nodes.some((n) => n.text.includes('Detail Tab Content')),
      );

      const returned = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: tab1Id },
      });
      assert.equal(returned.status, 'succeeded');
      const pingBtn = returned.data.nodes.find(
        (n) => n.role === 'button' && n.name === 'Ping Original',
      );
      assert.ok(pingBtn);
      const pinged = await browser.executeTool({
        name: 'click',
        args: { target: target(returned.data, pingBtn) },
      });
      assert.equal(pinged.status, 'succeeded');
      assert.ok(pinged.data.nodes.some((n) => n.text.includes('orig-clicked')));
    } finally {
      await browser.close();
    }
  } finally {
    await manager.close();
    await host.close();
  }
});

test('closing active popup via window.close() button and external popup.close() automatically falls back to opener without TargetClosedError', async () => {
  const host = await listen((req, res) => {
    if (serveFix06(req, res)) return;
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  const manager = new BrowserManager();
  try {
    const browser = await createTestSession(manager, [host.origin]);
    try {
      const nav = await browser.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/fix-06-frames.html` },
      });
      const tab1Id = nav.data.pageId;

      // Open two popups from tab1.
      const btnBlank = nav.data.nodes.find(
        (n) => n.nodeId === 'testid_btn-open-popup',
      );
      const after1 = await browser.executeTool({
        name: 'click',
        args: { target: target(nav.data, btnBlank) },
      });
      const tab2Id = after1.data.openPages.find((p) => p.openedByAction).pageId;

      const btnWin = after1.data.nodes.find(
        (n) => n.nodeId === 'testid_btn-open-popup-window-open',
      );
      const after2 = await browser.executeTool({
        name: 'click',
        args: { target: target(after1.data, btnWin) },
      });
      const tab3Id = after2.data.openPages.find((p) => p.openedByAction).pageId;

      // 1. Switch to tab2 and click window.close() button -> falls back to tab1 cleanly.
      const sw2 = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: tab2Id },
      });
      assert.equal(sw2.status, 'succeeded');
      const closeBtn = sw2.data.nodes.find(
        (n) => n.nodeId === 'testid_btn-close-popup',
      );
      assert.ok(closeBtn, 'expected btn-close-popup');
      const closedByClick = await browser.executeTool({
        name: 'click',
        args: { target: target(sw2.data, closeBtn) },
      });
      assert.equal(closedByClick.status, 'succeeded');
      assert.equal(browser.activePageId, tab1Id);
      assert.equal(closedByClick.data.pageId, tab1Id);
      assert.equal(
        closedByClick.data.displayUrl,
        `${host.origin}/fix-06-frames.html`,
      );
      assert.equal(closedByClick.data.openPages?.length, 2);
      assert.equal(
        closedByClick.data.openPages.some((p) => p.pageId === tab2Id),
        false,
      );

      // Switching to the closed tab fails cleanly with TARGET_NOT_FOUND.
      const swClosed = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: tab2Id },
      });
      assert.equal(swClosed.status, 'failed');
      assert.equal(swClosed.reasonCode, 'TARGET_NOT_FOUND');

      // 2. Switch to tab3 and close externally via Playwright popup.close() -> auto-fallback to tab1.
      const sw3 = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: tab3Id },
      });
      assert.equal(sw3.status, 'succeeded');
      assert.equal(browser.activePageId, tab3Id);
      const popup3 = browser.getPageById(tab3Id);
      assert.ok(popup3);
      await popup3.close();

      assert.equal(browser.activePageId, tab1Id);
      const recovered = await browser.getSnapshot();
      assert.equal(recovered.pageId, tab1Id);
      assert.equal(recovered.displayUrl, `${host.origin}/fix-06-frames.html`);
      assert.equal(
        recovered.openPages,
        undefined,
        'only original tab remains so openPages is omitted',
      );

      // Original tab remains fully interactive after both close paths.
      const btnAgain = recovered.nodes.find(
        (n) => n.nodeId === 'testid_btn-open-popup',
      );
      assert.ok(btnAgain);
      const reopened = await browser.executeTool({
        name: 'click',
        args: { target: target(recovered, btnAgain) },
      });
      assert.equal(reopened.status, 'succeeded');
      assert.equal(reopened.data.openPages?.length, 2);
    } finally {
      await browser.close();
    }
  } finally {
    await manager.close();
    await host.close();
  }
});

test('cross-origin new tab exposes redacted origin-only summary, blocks switch_page/bypass tools with TARGET_NOT_ALLOWED, and catches delayed TOCTOU redirect', async () => {
  const hostB = await listen((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Top Secret Cross Origin Title</title></head><body>
      <main><h1>CROSS_ORIGIN_SECRET_DOM</h1><p>Private cross-origin text</p></main>
    </body></html>`);
  });

  const hostA = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/delayed-cross-redirect') {
      setTimeout(() => {
        res.writeHead(302, {
          Location: `${hostB.origin}/landed-secret?token=supersecret`,
        });
        res.end();
      }, 450);
      return;
    }
    if (url.pathname === '/js-cross-redirect') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Bouncing</title>
        <script>location.replace('${hostB.origin}/js-landed?token=jssecret');</script>
      </head><body><p>Redirecting...</p></body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Allowed Host A</title></head><body>
      <main>
        <h1>Host A Main</h1>
        <button type="button" id="open-cross" onclick="window.open('${hostB.origin}/secret-path?token=leaked#frag', '_blank')">Open Cross Origin</button>
        <button type="button" id="open-delayed-redirect" onclick="window.open('/delayed-cross-redirect', '_blank')">Open Delayed Redirect</button>
        <button type="button" id="open-js-redirect" onclick="window.open('/js-cross-redirect', '_blank')">Open JS Redirect</button>
      </main>
    </body></html>`);
  });

  const manager = new BrowserManager();
  try {
    // Only hostA is allowed; hostB is cross-origin and disallowed.
    const browser = await createTestSession(manager, [hostA.origin]);
    try {
      const nav = await browser.executeTool({
        name: 'navigate',
        args: { url: `${hostA.origin}/` },
      });
      assert.equal(nav.status, 'succeeded');
      const tab1Id = nav.data.pageId;

      // 1. Open cross-origin popup and verify redacted summary.
      const crossBtn = nav.data.nodes.find(
        (n) => n.role === 'button' && n.name === 'Open Cross Origin',
      );
      assert.ok(crossBtn);
      const afterCross = await browser.executeTool({
        name: 'click',
        args: { target: target(nav.data, crossBtn) },
      });
      assert.equal(afterCross.status, 'succeeded');
      assert.equal(browser.activePageId, tab1Id);

      const crossSummary = afterCross.data.openPages?.find(
        (p) => p.openedByAction,
      );
      assert.ok(crossSummary, 'cross-origin tab should appear in openPages');
      assert.equal(crossSummary.displayUrl, hostB.origin);
      assert.equal(crossSummary.title, '');
      assert.equal(crossSummary.sameOrigin, false);
      assert.equal(crossSummary.switchable, false);
      assert.equal(crossSummary.active, false);

      const crossId = crossSummary.pageId;

      // 2. switch_page and every bypass tool on crossId must be denied with TARGET_NOT_ALLOWED.
      const blockedTools = [
        { name: 'switch_page', args: { pageId: crossId } },
        { name: 'observe', args: { pageId: crossId } },
        {
          name: 'scroll',
          args: { pageId: crossId, direction: 'down', pixels: 120 },
        },
        {
          name: 'wait_for',
          args: { pageId: crossId, condition: 'dom_ready', timeoutMs: 500 },
        },
        { name: 'capture', args: { pageId: crossId, reason: 'cross-check' } },
        { name: 'inspect_network', args: { pageId: crossId, limit: 10 } },
      ];
      for (const call of blockedTools) {
        const res = await browser.executeTool(call);
        assert.equal(res.status, 'denied', `${call.name} must be denied`);
        assert.equal(
          res.reasonCode,
          'TARGET_NOT_ALLOWED',
          `${call.name} must return TARGET_NOT_ALLOWED`,
        );
        assert.equal(browser.activePageId, tab1Id);
        const serialized = JSON.stringify(res.data);
        assert.equal(serialized.includes('CROSS_ORIGIN_SECRET_DOM'), false);
        assert.equal(serialized.includes('Top Secret Cross Origin'), false);
      }

      // 3. Delayed cross-origin redirect TOCTOU: switch_page catches hostB and refuses.
      const freshTab1 = await browser.getSnapshot({ forceFresh: true });
      const redirectBtn = freshTab1.nodes.find(
        (n) => n.role === 'button' && n.name === 'Open Delayed Redirect',
      );
      assert.ok(redirectBtn);
      const popupEvent = browser.getContext().waitForEvent('page');
      const afterRedirectOpen = await browser.executeTool({
        name: 'click',
        args: { target: target(freshTab1, redirectBtn) },
      });
      assert.equal(afterRedirectOpen.status, 'succeeded');
      const delayedPage = await popupEvent;
      const delayedId = browser.getPageId(delayedPage);
      assert.ok(delayedId);

      const swDelayed = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: delayedId },
      });
      assert.equal(swDelayed.status, 'denied');
      assert.equal(swDelayed.reasonCode, 'TARGET_NOT_ALLOWED');
      assert.equal(browser.activePageId, tab1Id);

      // 4. Inline JS location.replace redirect to cross-origin: switch_page refuses and summary is redacted.
      const freshAfterDelay = await browser.getSnapshot({ forceFresh: true });
      const jsRedirectBtn = freshAfterDelay.nodes.find(
        (n) => n.role === 'button' && n.name === 'Open JS Redirect',
      );
      assert.ok(jsRedirectBtn);
      const jsPopupEvent = browser.getContext().waitForEvent('page');
      const afterJsOpen = await browser.executeTool({
        name: 'click',
        args: { target: target(freshAfterDelay, jsRedirectBtn) },
      });
      assert.equal(afterJsOpen.status, 'succeeded');
      const jsPage = await jsPopupEvent;
      await jsPage.waitForURL(`${hostB.origin}/js-landed*`, { timeout: 5000 });
      const jsId = browser.getPageId(jsPage);
      assert.ok(jsId);

      const swJs = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: jsId },
      });
      assert.equal(swJs.status, 'denied');
      assert.equal(swJs.reasonCode, 'TARGET_NOT_ALLOWED');
      assert.equal(browser.activePageId, tab1Id);

      const postJsSnap = await browser.getSnapshot({ forceFresh: true });
      const jsSummary = postJsSnap.openPages?.find((p) => p.pageId === jsId);
      assert.ok(jsSummary);
      assert.equal(jsSummary.displayUrl, hostB.origin);
      assert.equal(jsSummary.title, '');
      assert.equal(jsSummary.switchable, false);
    } finally {
      await browser.close();
    }
  } finally {
    await manager.close();
    await hostA.close();
    await hostB.close();
  }
});

test('responseStatus stays isolated per tab across popup first-load (201/404), popup SPA pushState, blank popup, switching, and close fallback', async () => {
  const host = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/popup-201') {
      res.writeHead(201, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Popup 201</title></head><body>
        <main>
          <h1>Created Popup 201</h1>
          <button type="button" onclick="history.pushState({}, '', '/popup-201/sub'); document.querySelector('h1').textContent='Popup 201 Sub';">Popup SPA Route</button>
        </main>
      </body></html>`);
      return;
    }
    if (url.pathname === '/popup-404') {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Popup 404</title></head><body>
        <main>
          <h1>Missing Popup 404</h1>
          <button type="button" onclick="window.close()">Close 404 Popup</button>
        </main>
      </body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Main 200</title></head><body>
      <main>
        <h1>Main Page 200</h1>
        <button type="button" onclick="window.open('/popup-201', '_blank')">Open 201 Popup</button>
        <button type="button" onclick="window.open('/popup-404', '_blank')">Open 404 Popup</button>
        <button type="button" onclick="window.open('', '_blank')">Open Blank Popup</button>
      </main>
    </body></html>`);
  });

  const manager = new BrowserManager();
  try {
    const browser = await createTestSession(manager, [host.origin]);
    try {
      // Tab 1: HTTP 200.
      const nav = await browser.executeTool({
        name: 'navigate',
        args: { url: `${host.origin}/main-200` },
      });
      assert.equal(nav.status, 'succeeded');
      assert.equal(nav.data.responseStatus, 200);
      const tab1Id = nav.data.pageId;

      // Open 201 popup -> switch_page captures first-load 201 -> SPA pushState keeps 201.
      const btn201 = nav.data.nodes.find(
        (n) => n.role === 'button' && n.name === 'Open 201 Popup',
      );
      const after201 = await browser.executeTool({
        name: 'click',
        args: { target: target(nav.data, btn201) },
      });
      assert.equal(after201.data.responseStatus, 200);
      const popup201Id = after201.data.openPages.find(
        (p) => p.openedByAction,
      ).pageId;

      const sw201 = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: popup201Id },
      });
      assert.equal(sw201.status, 'succeeded');
      assert.equal(
        sw201.data.responseStatus,
        201,
        'first load of popup-201 must report 201 without borrowing tab1 200',
      );

      const spaBtn = sw201.data.nodes.find(
        (n) => n.role === 'button' && n.name === 'Popup SPA Route',
      );
      const afterSpa = await browser.executeTool({
        name: 'click',
        args: { target: target(sw201.data, spaBtn) },
      });
      assert.equal(afterSpa.status, 'succeeded');
      assert.equal(afterSpa.data.displayUrl, `${host.origin}/popup-201/sub`);
      assert.equal(afterSpa.data.responseStatus, 201);

      // Return to Tab 1 -> still 200.
      const back1 = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: tab1Id },
      });
      assert.equal(back1.status, 'succeeded');
      assert.equal(back1.data.responseStatus, 200);

      // Open 404 popup -> switch_page captures first-load 404 -> close falls back to Tab 1 (200).
      const btn404 = back1.data.nodes.find(
        (n) => n.role === 'button' && n.name === 'Open 404 Popup',
      );
      const after404 = await browser.executeTool({
        name: 'click',
        args: { target: target(back1.data, btn404) },
      });
      assert.equal(after404.data.responseStatus, 200);
      const popup404Id = after404.data.openPages.find(
        (p) => p.openedByAction,
      ).pageId;

      const sw404 = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: popup404Id },
      });
      assert.equal(sw404.status, 'succeeded');
      assert.equal(sw404.data.responseStatus, 404);

      const close404Btn = sw404.data.nodes.find(
        (n) => n.role === 'button' && n.name === 'Close 404 Popup',
      );
      const closed404 = await browser.executeTool({
        name: 'click',
        args: { target: target(sw404.data, close404Btn) },
      });
      assert.equal(closed404.status, 'succeeded');
      assert.equal(closed404.data.pageId, tab1Id);
      assert.equal(closed404.data.responseStatus, 200);

      // Open blank popup -> about:blank reports null on observe, denied on switch_page.
      const btnBlank = closed404.data.nodes.find(
        (n) => n.role === 'button' && n.name === 'Open Blank Popup',
      );
      const afterBlank = await browser.executeTool({
        name: 'click',
        args: { target: target(closed404.data, btnBlank) },
      });
      const blankSummary = afterBlank.data.openPages.find(
        (p) => p.openedByAction,
      );
      assert.equal(blankSummary.displayUrl, 'about:blank');
      assert.equal(blankSummary.switchable, false);

      const obsBlank = await browser.executeTool({
        name: 'observe',
        args: { pageId: blankSummary.pageId },
      });
      assert.equal(obsBlank.status, 'succeeded');
      assert.equal(obsBlank.data.responseStatus, null);

      const swBlank = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: blankSummary.pageId },
      });
      assert.equal(swBlank.status, 'denied');
      assert.equal(swBlank.reasonCode, 'TARGET_NOT_ALLOWED');

      // Re-verify popup201 still holds 201 and tab1 still holds 200.
      const check201 = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: popup201Id },
      });
      assert.equal(check201.data.responseStatus, 201);
      const checkTab1 = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: tab1Id },
      });
      assert.equal(checkTab1.data.responseStatus, 200);
    } finally {
      await browser.close();
    }
  } finally {
    await manager.close();
    await host.close();
  }
});

test('dialogs on switched popup and rrweb recording compatibility exclude cross-origin pages', async () => {
  const hostB = await listen((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Cross Record</title></head><body>
      <main><h1>CROSS_ORIGIN_RRWEB_LEAK_SECRET</h1></main>
    </body></html>`);
  });

  const hostA = await listen((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/record-popup') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Record Popup</title></head><body>
        <main>
          <h1>SAME_ORIGIN_POPUP_MARKER</h1>
          <button type="button" id="btn-alert" onclick="alert('Popup alert notice'); document.getElementById('dlg-out').textContent='alerted';">Trigger Alert</button>
          <button type="button" id="btn-confirm" onclick="document.getElementById('dlg-out').textContent = confirm('Popup confirm?') ? 'confirmed' : 'dismissed';">Trigger Confirm</button>
          <p id="dlg-out">none</p>
        </main>
      </body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Record Main</title></head><body>
      <main>
        <h1>SAME_ORIGIN_MAIN_MARKER</h1>
        <button type="button" onclick="window.open('/record-popup', '_blank')">Open Same Record Popup</button>
        <button type="button" onclick="window.open('${hostB.origin}/cross-record', '_blank')">Open Cross Record Popup</button>
      </main>
    </body></html>`);
  });

  const manager = new BrowserManager();
  try {
    const browser = await createTestSession(manager, [hostA.origin], {
      mode: 'approved_workflows',
      writeScope: [hostA.origin],
      enableRecording: true,
    });
    try {
      const nav = await browser.executeTool({
        name: 'navigate',
        args: { url: `${hostA.origin}/record-main` },
      });
      assert.equal(nav.status, 'succeeded');
      const tab1Id = nav.data.pageId;
      await new Promise((r) => setTimeout(r, 150));

      // Open same-origin popup and switch to it.
      const openSameBtn = nav.data.nodes.find(
        (n) => n.role === 'button' && n.name === 'Open Same Record Popup',
      );
      const afterSame = await browser.executeTool({
        name: 'click',
        args: { target: target(nav.data, openSameBtn) },
      });
      const popupId = afterSame.data.openPages.find(
        (p) => p.openedByAction,
      ).pageId;

      const swPopup = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: popupId },
      });
      assert.equal(swPopup.status, 'succeeded');
      await new Promise((r) => setTimeout(r, 150));

      // Trigger alert on popup -> recorded in popup's dialogs.
      const alertBtn = swPopup.data.nodes.find(
        (n) => n.role === 'button' && n.name === 'Trigger Alert',
      );
      const afterAlert = await browser.executeTool({
        name: 'click',
        args: { target: target(swPopup.data, alertBtn) },
      });
      assert.equal(afterAlert.status, 'succeeded');
      assert.ok(
        afterAlert.data.dialogs?.some(
          (d) =>
            d.type === 'alert' &&
            d.message === 'Popup alert notice' &&
            d.outcome === 'accepted',
        ),
        'alert dialog on switched popup should be recorded',
      );

      // Trigger confirm with onDialog: accept inside approved writeScope.
      const confirmBtn = afterAlert.data.nodes.find(
        (n) => n.role === 'button' && n.name === 'Trigger Confirm',
      );
      const afterConfirm = await browser.executeTool({
        name: 'click',
        args: {
          target: target(afterAlert.data, confirmBtn),
          onDialog: 'accept',
        },
      });
      assert.equal(afterConfirm.status, 'succeeded');
      assert.ok(
        afterConfirm.data.dialogs?.some(
          (d) =>
            d.type === 'confirm' &&
            d.message === 'Popup confirm?' &&
            d.outcome === 'accepted',
        ),
      );
      assert.ok(
        afterConfirm.data.nodes.some((n) => n.text.includes('confirmed')),
      );

      // Switch back to tab1 -> no dialog leak from popup, then open cross-origin popup.
      const back1 = await browser.executeTool({
        name: 'switch_page',
        args: { pageId: tab1Id },
      });
      assert.equal(back1.status, 'succeeded');
      assert.equal(back1.data.dialogs, undefined);

      const openCrossBtn = back1.data.nodes.find(
        (n) => n.role === 'button' && n.name === 'Open Cross Record Popup',
      );
      const crossPagePromise = browser.getContext().waitForEvent('page');
      const afterCross = await browser.executeTool({
        name: 'click',
        args: { target: target(back1.data, openCrossBtn) },
      });
      assert.equal(afterCross.status, 'succeeded');
      const crossPage = await crossPagePromise;
      await crossPage.waitForLoadState('load');
      await new Promise((r) => setTimeout(r, 150));
      // Explicitly invoke cross-origin rrweb flush to prove exposeBinding drops it!
      await crossPage
        .evaluate(() => globalThis.__localqa_rrweb_flush?.())
        .catch(() => {});

      await browser.flushRecording();
      await new Promise((r) => setTimeout(r, 250));

      const recording = await browser.getRecording();
      assert.ok(recording);
      assert.notEqual(recording.status, 'degraded');
      assert.ok(recording.events.length > 0);
      const serialized = JSON.stringify(recording.events);
      assert.equal(
        serialized.includes('SAME_ORIGIN_MAIN_MARKER'),
        true,
        'same-origin main page should be recorded',
      );
      assert.equal(
        serialized.includes('SAME_ORIGIN_POPUP_MARKER'),
        true,
        'same-origin switched popup should be recorded',
      );
      assert.equal(
        serialized.includes('CROSS_ORIGIN_RRWEB_LEAK_SECRET'),
        false,
        'cross-origin popup events must never enter rrweb recording',
      );
    } finally {
      await browser.close();
    }
  } finally {
    await manager.close();
    await hostA.close();
    await hostB.close();
  }
});
