import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import {
  BrowserSessionImpl,
  ReplayAssetCollector,
  SessionRecorder,
} from '../dist/index.js';

const ids = () => ({
  projectId: randomUUID(),
  runId: randomUUID(),
  taskId: randomUUID(),
});

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function createOriginFilter(allowedOrigins) {
  const allowed = new Set(
    allowedOrigins.map((origin) => new URL(origin).origin.toLowerCase()),
  );
  const isUrlAllowed = (rawUrl) => {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
      }
      return allowed.has(parsed.origin.toLowerCase());
    } catch {
      return false;
    }
  };
  const isPageAllowed = (page) => {
    if (!page || page.isClosed?.()) return false;
    return isUrlAllowed(page.url?.() ?? '');
  };
  return { isPageAllowed, isUrlAllowed };
}

function fakePage(initialUrl = 'about:blank') {
  let currentUrl = initialUrl;
  let closed = false;
  const context = new EventEmitter();
  context.isClosed = () => false;
  const mainFrame = {
    url: () => currentUrl,
    parentFrame: () => null,
  };
  const page = Object.assign(new EventEmitter(), {
    url: () => currentUrl,
    setUrl(next) {
      currentUrl = next;
    },
    isClosed: () => closed,
    close() {
      closed = true;
    },
    context: () => context,
    mainFrame: () => mainFrame,
  });
  mainFrame.page = () => page;
  return { page, mainFrame, context };
}

function fakeRequest(
  url,
  {
    method = 'GET',
    resourceType = 'fetch',
    isNavigation = false,
    frame = null,
    frameThrows = false,
    errorText = 'net::ERR_FAILED',
    redirectedFrom = null,
  } = {},
) {
  return {
    url: () => url,
    method: () => method,
    resourceType: () => resourceType,
    isNavigationRequest: () => isNavigation,
    frame: () => {
      if (frameThrows) throw new Error('Frame was detached');
      return frame;
    },
    failure: () => ({ errorText }),
    redirectedFrom: () => redirectedFrom,
  };
}

function fakeNetworkResponse(req, { status = 200, url = req.url() } = {}) {
  return {
    url: () => url,
    request: () => req,
    status: () => status,
    ok: () => status >= 200 && status < 300,
  };
}

function fakeDownload(url, filename = 'report.csv') {
  let deleted = false;
  return {
    url: () => url,
    suggestedFilename: () => filename,
    failure: async () => null,
    async delete() {
      deleted = true;
    },
    wasDeleted: () => deleted,
  };
}

function fakeAssetResponse({
  url,
  body = 'png-bytes',
  resourceType = 'image',
  contentType = 'image/png',
  status = 200,
  method = 'GET',
  contentLength,
  frame,
  frameThrows = false,
  withFrameMethod = true,
  onHeadersRead,
  onBodyRead,
}) {
  const req = {
    method: () => method,
    resourceType: () => resourceType,
    url: () => url,
    redirectedFrom: () => null,
  };
  const res = {
    request: () => req,
    url: () => url,
    status: () => status,
    headers: () => {
      onHeadersRead?.();
      return {
        ...(contentType ? { 'content-type': contentType } : {}),
        ...(contentLength !== undefined
          ? { 'content-length': String(contentLength) }
          : {}),
      };
    },
    body: async () => {
      onBodyRead?.();
      return Buffer.from(body);
    },
  };
  if (withFrameMethod) {
    res.frame = () => {
      if (frameThrows) throw new Error('Frame was detached');
      return frame;
    };
  }
  return res;
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

test('SessionRecorder without filter predicates remains backward-compatible for any page URL', async () => {
  const recorder = new SessionRecorder(ids());
  const { page, mainFrame } = fakePage('about:blank');
  recorder.attachToPage(page);

  page.emit('console', {
    type: () => 'log',
    text: () => 'legacy-console-entry',
  });
  page.emit('pageerror', new Error('legacy-pageerror'));
  const req = fakeRequest('https://any.example.test/api/legacy', {
    frame: mainFrame,
  });
  page.emit('request', req);
  page.emit('response', fakeNetworkResponse(req, { status: 200 }));
  const download = fakeDownload('https://any.example.test/legacy.csv');
  page.emit('download', download);

  const summary = recorder.getSnapshotSummaries();
  assert.ok(summary.consoleSummary.some((l) => l.includes('legacy-console')));
  assert.ok(summary.consoleSummary.some((l) => l.includes('legacy-pageerror')));
  assert.ok(summary.networkSummary.some((e) => e.url.includes('/api/legacy')));
  assert.equal(recorder.getRecordingConsoleEntries().length, 2);
  assert.equal(recorder.getRecordingNetworkEntries().length, 1);
  const downloads = await recorder.takeDownloads(page);
  assert.equal(downloads.length, 1);
});

test('SessionRecorder isolates cross-origin popup console, pageerror, network and downloads while keeping allowed page telemetry and CDN subresources', async () => {
  const filter = createOriginFilter(['https://app.allowed.test']);
  const recorder = new SessionRecorder({ ...ids(), ...filter });
  const main = fakePage('https://app.allowed.test/home');
  const popup = fakePage('https://evil.cross.test/popup');
  recorder.attachToPage(main.page);
  recorder.attachToPage(popup.page);

  // Cross-origin popup activity must be completely dropped.
  popup.page.emit('console', {
    type: () => 'log',
    text: () => 'CROSS_CONSOLE_LOG_SECRET',
  });
  popup.page.emit('console', {
    type: () => 'error',
    text: () => 'CROSS_CONSOLE_ERR_SECRET',
  });
  popup.page.emit('pageerror', new Error('CROSS_PAGEERROR_SECRET'));

  const crossReq = fakeRequest(
    'https://evil.cross.test/api/CROSS_NET_SECRET_PATH',
    { frame: popup.mainFrame },
  );
  popup.page.emit('request', crossReq);
  popup.page.emit('response', fakeNetworkResponse(crossReq, { status: 200 }));

  const crossFailReq = fakeRequest(
    'https://evil.cross.test/api/CROSS_FAIL_SECRET_PATH',
    { frame: popup.mainFrame },
  );
  popup.page.emit('request', crossFailReq);
  popup.page.emit('requestfailed', crossFailReq);

  const crossDownload = fakeDownload(
    'https://evil.cross.test/CROSS_SECRET.csv',
    'CROSS_SECRET.csv',
  );
  popup.page.emit('download', crossDownload);

  // Allowed main page activity (including third-party CDN subresource) stays intact.
  main.page.emit('console', {
    type: () => 'log',
    text: () => 'ALLOWED_MAIN_CONSOLE',
  });
  main.page.emit('pageerror', new Error('ALLOWED_MAIN_PAGEERROR'));

  const allowedReq = fakeRequest('https://app.allowed.test/api/allowed-ok', {
    frame: main.mainFrame,
  });
  main.page.emit('request', allowedReq);
  main.page.emit('response', fakeNetworkResponse(allowedReq, { status: 200 }));

  const cdnReq = fakeRequest('https://cdn.thirdparty.test/logo.png', {
    resourceType: 'image',
    frame: main.mainFrame,
  });
  main.page.emit('request', cdnReq);
  main.page.emit('response', fakeNetworkResponse(cdnReq, { status: 200 }));

  const mainDownload = fakeDownload(
    'https://app.allowed.test/report.csv',
    'report.csv',
  );
  main.page.emit('download', mainDownload);

  await flushMicrotasks();

  const summary = recorder.getSnapshotSummaries();
  const serialized = JSON.stringify({
    summary,
    rawConsole: recorder.getRawConsole(),
    rawNetwork: recorder.getRawNetwork(),
    recConsole: recorder.getRecordingConsoleEntries(),
    recNetwork: recorder.getRecordingNetworkEntries(),
  });

  for (const forbidden of [
    'CROSS_CONSOLE_LOG_SECRET',
    'CROSS_CONSOLE_ERR_SECRET',
    'CROSS_PAGEERROR_SECRET',
    'CROSS_NET_SECRET_PATH',
    'CROSS_FAIL_SECRET_PATH',
    'evil.cross.test',
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `expected zero leakage of ${forbidden}`,
    );
  }

  assert.ok(
    summary.consoleSummary.some((l) => l.includes('ALLOWED_MAIN_CONSOLE')),
  );
  assert.ok(
    summary.consoleSummary.some((l) => l.includes('ALLOWED_MAIN_PAGEERROR')),
  );
  assert.ok(
    summary.networkSummary.some((e) => e.url.includes('/api/allowed-ok')),
  );
  assert.ok(
    summary.networkSummary.some((e) =>
      e.url.includes('cdn.thirdparty.test/logo.png'),
    ),
  );
  assert.equal(recorder.getRecordingConsoleEntries().length, 2);
  assert.equal(recorder.getRecordingNetworkEntries().length, 2);

  assert.equal(crossDownload.wasDeleted(), true);
  assert.deepEqual(await recorder.takeDownloads(popup.page, 0), []);
  const mainDownloads = await recorder.takeDownloads(main.page);
  assert.equal(mainDownloads.length, 1);
  assert.equal(mainDownloads[0].suggestedFilename, 'report.csv');
});

test('SessionRecorder handles about:blank initial navigation race for both allowed pages and cross-origin popups', () => {
  const filter = createOriginFilter(['https://app.allowed.test']);
  const recorder = new SessionRecorder({ ...ids(), ...filter });

  // 1. Newly opened popup still at about:blank navigating to cross-origin.
  const crossPopup = fakePage('about:blank');
  recorder.attachToPage(crossPopup.page);

  const popupInitialNav = fakeRequest(
    'https://evil.cross.test/popup-entry?secret=1',
    {
      resourceType: 'document',
      isNavigation: true,
      frame: crossPopup.mainFrame,
    },
  );
  crossPopup.page.emit('request', popupInitialNav);
  crossPopup.page.emit(
    'response',
    fakeNetworkResponse(popupInitialNav, { status: 200 }),
  );

  // Playwright 1.63 popup race where req.frame() throws before frame attachment.
  const popupThrowingFrameNav = fakeRequest(
    'https://evil.cross.test/popup-race-entry',
    {
      resourceType: 'document',
      isNavigation: true,
      frameThrows: true,
    },
  );
  crossPopup.page.emit('request', popupThrowingFrameNav);
  crossPopup.page.emit('requestfailed', popupThrowingFrameNav);

  // Non-navigation console/fetch while still on about:blank must be dropped.
  crossPopup.page.emit('console', {
    type: () => 'log',
    text: () => 'ABOUT_BLANK_POPUP_CONSOLE',
  });
  const blankFetch = fakeRequest('https://evil.cross.test/api/blank-fetch', {
    frame: crossPopup.mainFrame,
  });
  crossPopup.page.emit('request', blankFetch);
  crossPopup.page.emit(
    'response',
    fakeNetworkResponse(blankFetch, { status: 200 }),
  );

  // 2. Main page starting at about:blank navigating to allowed origin MUST keep
  // its initial document request/response.
  const main = fakePage('about:blank');
  recorder.attachToPage(main.page);

  const mainInitialNav = fakeRequest('https://app.allowed.test/start', {
    resourceType: 'document',
    isNavigation: true,
    frame: main.mainFrame,
  });
  main.page.emit('request', mainInitialNav);
  main.page.emit(
    'response',
    fakeNetworkResponse(mainInitialNav, { status: 200 }),
  );

  // 3. Allowed page triggers 302 to cross-origin while page.url() is still allowed.
  main.page.setUrl('https://app.allowed.test/start');
  const jumpReq = fakeRequest('https://app.allowed.test/jump', {
    resourceType: 'document',
    isNavigation: true,
    frame: main.mainFrame,
  });
  main.page.emit('request', jumpReq);
  main.page.emit('response', fakeNetworkResponse(jumpReq, { status: 302 }));

  const redirectedCrossReq = fakeRequest(
    'https://evil.cross.test/302-secret-target',
    {
      resourceType: 'document',
      isNavigation: true,
      frame: main.mainFrame,
      redirectedFrom: jumpReq,
    },
  );
  main.page.emit('request', redirectedCrossReq);
  main.page.emit(
    'response',
    fakeNetworkResponse(redirectedCrossReq, { status: 200 }),
  );

  const serialized = JSON.stringify({
    summary: recorder.getSnapshotSummaries(),
    recConsole: recorder.getRecordingConsoleEntries(),
    recNetwork: recorder.getRecordingNetworkEntries(),
  });
  assert.equal(serialized.includes('evil.cross.test'), false);
  assert.equal(serialized.includes('ABOUT_BLANK_POPUP_CONSOLE'), false);
  assert.equal(serialized.includes('302-secret-target'), false);

  const recUrls = recorder.getRecordingNetworkEntries().map((e) => e.url);
  assert.deepEqual(recUrls, [
    'https://app.allowed.test/start',
    'https://app.allowed.test/jump',
  ]);
  assert.equal(recorder.getRecordingNetworkEntries()[0].status, 200);
  assert.equal(recorder.getRecordingNetworkEntries()[1].status, 302);
});

test('SessionRecorder silences telemetry after a page drifts out of allowedOrigins and resumes when navigating back', () => {
  const filter = createOriginFilter(['https://app.allowed.test']);
  const recorder = new SessionRecorder({ ...ids(), ...filter });
  const { page, mainFrame } = fakePage('https://app.allowed.test/dashboard');
  recorder.attachToPage(page);

  const inflightReq = fakeRequest('https://app.allowed.test/api/inflight', {
    frame: mainFrame,
  });
  page.emit('request', inflightReq);

  // Page drifts to cross-origin.
  page.setUrl('https://evil.cross.test/drifted');

  // Late response for pre-drift request and any post-drift activity are dropped.
  page.emit(
    'response',
    fakeNetworkResponse(inflightReq, {
      status: 200,
      url: 'https://evil.cross.test/leaked-response',
    }),
  );
  page.emit('console', {
    type: () => 'log',
    text: () => 'DRIFTED_CONSOLE_SECRET',
  });
  page.emit('pageerror', new Error('DRIFTED_PAGEERROR_SECRET'));
  const driftedReq = fakeRequest('https://evil.cross.test/api/drifted-secret', {
    frame: mainFrame,
  });
  page.emit('request', driftedReq);
  page.emit('response', fakeNetworkResponse(driftedReq, { status: 200 }));

  // Navigate back to allowed origin while page.url() is still evil.cross.test.
  const recoverNav = fakeRequest('https://app.allowed.test/recovered', {
    resourceType: 'document',
    isNavigation: true,
    frame: mainFrame,
  });
  page.emit('request', recoverNav);
  page.emit('response', fakeNetworkResponse(recoverNav, { status: 200 }));
  page.setUrl('https://app.allowed.test/recovered');

  page.emit('console', {
    type: () => 'log',
    text: () => 'RECOVERED_CONSOLE_OK',
  });

  const serialized = JSON.stringify({
    summary: recorder.getSnapshotSummaries(),
    recConsole: recorder.getRecordingConsoleEntries(),
    recNetwork: recorder.getRecordingNetworkEntries(),
  });
  assert.equal(serialized.includes('evil.cross.test'), false);
  assert.equal(serialized.includes('DRIFTED_CONSOLE_SECRET'), false);
  assert.equal(serialized.includes('DRIFTED_PAGEERROR_SECRET'), false);
  assert.equal(serialized.includes('drifted-secret'), false);
  assert.ok(serialized.includes('RECOVERED_CONSOLE_OK'));
  assert.ok(serialized.includes('https://app.allowed.test/recovered'));
});

test('SessionRecorder fails closed when filter predicates throw and still answers dialogs on disallowed pages', async () => {
  const recorder = new SessionRecorder({
    ...ids(),
    isPageAllowed: () => {
      throw new Error('predicate exploded');
    },
    isUrlAllowed: () => {
      throw new Error('url predicate exploded');
    },
  });
  const { page, mainFrame } = fakePage('https://app.allowed.test/home');
  recorder.attachToPage(page);

  page.emit('console', { type: () => 'log', text: () => 'SHOULD_NOT_APPEAR' });
  page.emit('pageerror', new Error('SHOULD_NOT_APPEAR_ERR'));
  const nav = fakeRequest('https://app.allowed.test/home', {
    resourceType: 'document',
    isNavigation: true,
    frame: mainFrame,
  });
  page.emit('request', nav);
  page.emit('response', fakeNetworkResponse(nav, { status: 200 }));

  assert.deepEqual(recorder.getRawConsole(), []);
  assert.deepEqual(recorder.getRawNetwork(), []);

  let dismissed = false;
  let messageRead = false;
  page.emit('dialog', {
    type: () => 'confirm',
    message: () => {
      messageRead = true;
      return 'cross-origin confirm';
    },
    defaultValue: () => '',
    accept: async () => {},
    dismiss: async () => {
      dismissed = true;
    },
  });
  await flushMicrotasks();
  assert.equal(dismissed, true, 'dialogs on disallowed pages still settle');
  assert.equal(
    messageRead,
    false,
    'dialog.message() must not be read on disallowed pages',
  );
  assert.deepEqual(
    recorder.takeDialogs(page),
    [],
    'disallowed page dialog must not be queued in dialogRecords',
  );
});

test('SessionRecorder answers drifted cross-origin page dialogs without leaking them into subsequent allowed snapshots', async () => {
  const filter = createOriginFilter(['https://app.allowed.test']);
  const recorder = new SessionRecorder({ ...ids(), ...filter });
  const { page } = fakePage('https://app.allowed.test/start');
  recorder.attachToPage(page);

  // Page drifts to cross-origin and triggers an alert with sensitive text.
  page.setUrl('https://evil.cross.test/drifted');
  let acceptedCross = false;
  let crossMessageRead = false;
  page.emit('dialog', {
    type: () => 'alert',
    message: () => {
      crossMessageRead = true;
      return 'CROSS_ORIGIN_ALERT_SECRET';
    },
    defaultValue: () => '',
    accept: async () => {
      acceptedCross = true;
    },
    dismiss: async () => {},
  });
  await flushMicrotasks();
  assert.equal(
    acceptedCross,
    true,
    'cross-origin alert must still be accepted',
  );
  assert.equal(
    crossMessageRead,
    false,
    'cross-origin dialog message must never be read',
  );

  // Page navigates back to allowed origin: takeDialogs must not leak prior cross-origin alert.
  page.setUrl('https://app.allowed.test/recovered');
  assert.deepEqual(recorder.takeDialogs(page), []);

  // Subsequent dialog on allowed origin is still recorded normally.
  let acceptedAllowed = false;
  page.emit('dialog', {
    type: () => 'alert',
    message: () => 'ALLOWED_ALERT_OK',
    defaultValue: () => '',
    accept: async () => {
      acceptedAllowed = true;
    },
    dismiss: async () => {},
  });
  await flushMicrotasks();
  assert.equal(acceptedAllowed, true);
  const dialogs = recorder.takeDialogs(page);
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].message, 'ALLOWED_ALERT_OK');
});

test('ReplayAssetCollector isolates cross-origin popups, about:blank races, detached frames and cross-origin/nested iframes while preserving allowed CDN assets', async () => {
  const filter = createOriginFilter(['https://app.allowed.test']);
  const context = new EventEmitter();
  const collector = new ReplayAssetCollector({
    isSensitiveUrl: () => false,
    ...filter,
    maxAssetBytes: 100,
  });
  collector.attach(context);

  const allowedMain = fakePage('https://app.allowed.test/home');
  const crossPopup = fakePage('https://evil.cross.test/popup');
  const blankPopup = fakePage('about:blank');

  // Same-origin child iframe, about:srcdoc child iframe, cross-origin iframe,
  // and an about:srcdoc grandchild nested inside the cross-origin iframe.
  const sameOriginIframe = {
    url: () => 'https://app.allowed.test/embed',
    page: () => allowedMain.page,
    parentFrame: () => allowedMain.mainFrame,
  };
  const directSrcdocIframe = {
    url: () => 'about:srcdoc',
    page: () => allowedMain.page,
    parentFrame: () => allowedMain.mainFrame,
  };
  const crossOriginIframe = {
    url: () => 'https://evil.cross.test/embed',
    page: () => allowedMain.page,
    parentFrame: () => allowedMain.mainFrame,
  };
  const nestedSrcdocInCrossIframe = {
    url: () => 'about:srcdoc',
    page: () => allowedMain.page,
    parentFrame: () => crossOriginIframe,
  };

  let blockedHeadersReads = 0;
  let blockedBodyReads = 0;

  // Allowed responses (must be kept).
  context.emit(
    'response',
    fakeAssetResponse({
      url: 'https://app.allowed.test/app.png',
      body: 'allowed-app-png',
      frame: allowedMain.mainFrame,
    }),
  );
  context.emit(
    'response',
    fakeAssetResponse({
      url: 'https://cdn.thirdparty.test/theme.css',
      body: 'body{color:black}',
      resourceType: 'stylesheet',
      contentType: 'text/css',
      frame: allowedMain.mainFrame,
    }),
  );
  context.emit(
    'response',
    fakeAssetResponse({
      url: 'https://cdn.thirdparty.test/embed.woff2',
      body: 'woff2-data',
      resourceType: 'font',
      contentType: 'font/woff2',
      frame: sameOriginIframe,
    }),
  );
  context.emit(
    'response',
    fakeAssetResponse({
      url: 'https://app.allowed.test/srcdoc.png',
      body: 'srcdoc-png',
      frame: directSrcdocIframe,
    }),
  );
  // Frame-less synthetic response on allowed origin (matches task-auth-privacy.test.mjs).
  context.emit(
    'response',
    fakeAssetResponse({
      url: 'https://app.allowed.test/synthetic-ok.svg',
      body: '<svg>ok</svg>',
      contentType: 'image/svg+xml',
      withFrameMethod: false,
    }),
  );

  // Blocked responses (must NEVER be kept, read, or counted as skipped).
  context.emit(
    'response',
    fakeAssetResponse({
      url: 'https://evil.cross.test/secret.png',
      body: 'cross-secret',
      contentLength: 999_999,
      frame: crossPopup.mainFrame,
      onHeadersRead: () => {
        blockedHeadersReads += 1;
      },
      onBodyRead: () => {
        blockedBodyReads += 1;
      },
    }),
  );
  context.emit(
    'response',
    fakeAssetResponse({
      url: 'https://app.allowed.test/loaded-by-cross-popup.png',
      body: 'cross-loaded-allowed',
      frame: crossPopup.mainFrame,
      onBodyRead: () => {
        blockedBodyReads += 1;
      },
    }),
  );
  context.emit(
    'response',
    fakeAssetResponse({
      url: 'https://evil.cross.test/early-blank-race.png',
      body: 'early-race',
      frame: blankPopup.mainFrame,
      onBodyRead: () => {
        blockedBodyReads += 1;
      },
    }),
  );
  context.emit(
    'response',
    fakeAssetResponse({
      url: 'https://evil.cross.test/detached-frame.png',
      body: 'detached',
      frameThrows: true,
      onBodyRead: () => {
        blockedBodyReads += 1;
      },
    }),
  );
  context.emit(
    'response',
    fakeAssetResponse({
      url: 'https://evil.cross.test/iframe-secret.png',
      body: 'iframe-secret',
      frame: crossOriginIframe,
      onBodyRead: () => {
        blockedBodyReads += 1;
      },
    }),
  );
  context.emit(
    'response',
    fakeAssetResponse({
      url: 'https://evil.cross.test/nested-srcdoc-secret.png',
      body: 'nested-secret',
      frame: nestedSrcdocInCrossIframe,
      onBodyRead: () => {
        blockedBodyReads += 1;
      },
    }),
  );
  context.emit(
    'response',
    fakeAssetResponse({
      url: 'https://evil.cross.test/synthetic-bad.svg',
      body: '<svg>bad</svg>',
      contentType: 'image/svg+xml',
      withFrameMethod: false,
      onBodyRead: () => {
        blockedBodyReads += 1;
      },
    }),
  );

  await collector.settle();
  const snapshot = collector.snapshot();

  assert.equal(
    blockedHeadersReads,
    0,
    'disallowed responses never read headers',
  );
  assert.equal(blockedBodyReads, 0, 'disallowed responses never read body');
  assert.equal(
    snapshot.skipped,
    0,
    'disallowed oversized responses must not increment skipped counter',
  );
  assert.deepEqual(snapshot.urls.map((item) => item.url).sort(), [
    'https://app.allowed.test/app.png',
    'https://app.allowed.test/srcdoc.png',
    'https://app.allowed.test/synthetic-ok.svg',
    'https://cdn.thirdparty.test/embed.woff2',
    'https://cdn.thirdparty.test/theme.css',
  ]);
  const keptShas = new Set(snapshot.files.map((file) => file.sha256));
  assert.equal(keptShas.has(sha('allowed-app-png')), true);
  assert.equal(keptShas.has(sha('cross-secret')), false);
  assert.equal(keptShas.has(sha('iframe-secret')), false);
  assert.equal(keptShas.has(sha('nested-secret')), false);
});

test('BrowserSessionImpl wires allowedOrigins filter into SessionRecorder and ReplayAssetCollector for registered popup pages', async () => {
  const context = new EventEmitter();
  context.isClosed = () => false;
  context.close = async () => {};
  context.pages = () => [main.page, crossPopup.page, allowedPopup.page];

  const main = fakePage('https://app.allowed.test/home');
  const crossPopup = fakePage('https://evil.cross.test/popup');
  const allowedPopup = fakePage('https://app.allowed.test/child');
  for (const entry of [main, crossPopup, allowedPopup]) {
    entry.page.context = () => context;
    entry.page.frames = () => [entry.mainFrame];
    entry.page.evaluate = async () => {};
  }

  const session = new BrowserSessionImpl(
    randomUUID(),
    {
      ...ids(),
      allowedOrigins: ['https://app.allowed.test'],
      enableRecording: true,
    },
    context,
    main.page,
    randomUUID(),
  );

  try {
    context.emit('page', crossPopup.page);
    context.emit('page', allowedPopup.page);

    // Cross-origin popup events must be completely dropped.
    crossPopup.page.emit('console', {
      type: () => 'log',
      text: () => 'SESSION_CROSS_CONSOLE_SECRET',
    });
    crossPopup.page.emit('pageerror', new Error('SESSION_CROSS_PAGEERROR'));
    const crossReq = fakeRequest(
      'https://evil.cross.test/api/SESSION_CROSS_NET',
      { frame: crossPopup.mainFrame },
    );
    crossPopup.page.emit('request', crossReq);
    crossPopup.page.emit(
      'response',
      fakeNetworkResponse(crossReq, { status: 200 }),
    );
    context.emit(
      'response',
      fakeAssetResponse({
        url: 'https://evil.cross.test/session-cross.png',
        body: 'session-cross-bytes',
        frame: crossPopup.mainFrame,
      }),
    );

    // Allowed popup events must be recorded normally.
    allowedPopup.page.emit('console', {
      type: () => 'log',
      text: () => 'SESSION_ALLOWED_POPUP_CONSOLE',
    });
    const allowedReq = fakeRequest(
      'https://app.allowed.test/api/session-allowed-popup',
      { frame: allowedPopup.mainFrame },
    );
    allowedPopup.page.emit('request', allowedReq);
    allowedPopup.page.emit(
      'response',
      fakeNetworkResponse(allowedReq, { status: 200 }),
    );
    context.emit(
      'response',
      fakeAssetResponse({
        url: 'https://app.allowed.test/session-allowed.png',
        body: 'session-allowed-bytes',
        frame: allowedPopup.mainFrame,
      }),
    );

    await session.flushRecording();
    const recording = await session.getRecording();
    assert.ok(recording);

    const serialized = JSON.stringify({
      summaries: session.recorder.getSnapshotSummaries(),
      rawNet: session.recorder.getRawNetwork(),
      rawCon: session.recorder.getRawConsole(),
      recNet: recording.networkEntries,
      recCon: recording.consoleEntries,
      assetUrls: recording.assets?.urls ?? [],
    });

    for (const forbidden of [
      'SESSION_CROSS_CONSOLE_SECRET',
      'SESSION_CROSS_PAGEERROR',
      'SESSION_CROSS_NET',
      'session-cross.png',
      'evil.cross.test',
    ]) {
      assert.equal(
        serialized.includes(forbidden),
        false,
        `BrowserSessionImpl leaked ${forbidden}`,
      );
    }

    assert.ok(serialized.includes('SESSION_ALLOWED_POPUP_CONSOLE'));
    assert.ok(serialized.includes('/api/session-allowed-popup'));
    assert.ok(serialized.includes('session-allowed.png'));
  } finally {
    await session.close();
  }
});
