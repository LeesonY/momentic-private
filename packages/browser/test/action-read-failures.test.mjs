import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  collectActionReadFailures,
  normalizePollingSignature,
  safeReadFailurePath,
} from '../dist/executor.js';
import { BrowserSessionImpl } from '../dist/session.js';

const now = Date.now();
const at = (offset = 0) => new Date(now + offset).toISOString();
const entry = (overrides = {}) => ({
  at: at(-1),
  method: 'GET',
  url: 'https://app.example/api/list',
  resourceType: 'xhr',
  status: 401,
  failed: true,
  ...overrides,
});
const requestStart = (overrides = {}) =>
  entry({ at: at(-50), status: null, failed: false, ...overrides });

test('action read failures include failed GET/HEAD/POST XHR/fetch only, bounded and redacted', () => {
  const token = '1234567890abcdef1234567890abcdef';
  const listUrl = `https://app.example/api/items/${token}?access_token=TOPSECRET&filter=open`;
  const headUrl =
    'https://app.example/api/sessions/access-token/SECRET_VALUE/records?x=1';
  const searchUrl = 'https://app.example/api/search';
  const rows = [
    requestStart({ url: listUrl }),
    entry({ url: listUrl }),
    requestStart({ method: 'HEAD', resourceType: 'fetch', url: headUrl }),
    entry({
      method: 'HEAD',
      resourceType: 'fetch',
      status: null,
      url: headUrl,
    }),
    requestStart({ method: 'POST', url: searchUrl }),
    entry({ method: 'POST', url: searchUrl }),
    requestStart({ method: 'DELETE', url: 'https://app.example/api/delete' }),
    entry({ method: 'DELETE', url: 'https://app.example/api/delete' }),
    requestStart({
      at: at(-2_000),
      url: 'https://app.example/api/pre-action',
    }),
    entry({ at: at(-1), url: 'https://app.example/api/pre-action' }),
    requestStart({
      at: at(-10_000),
      url: 'https://app.example/api/old',
    }),
    entry({ at: at(-9_999), url: 'https://app.example/api/old' }),
    requestStart({
      resourceType: 'image',
      url: 'https://app.example/broken.png',
    }),
    requestStart({ url: 'https://app.example/api/redirect' }),
    entry({
      status: 302,
      failed: false,
      url: 'https://app.example/api/redirect',
    }),
    requestStart({
      at: at(10_000),
      url: 'https://app.example/api/future',
    }),
    entry({ at: at(10_001), url: 'https://app.example/api/future' }),
  ];
  const result = collectActionReadFailures(rows, now - 100, now);
  assert.deepEqual(result, {
    items: [
      { method: 'GET', path: '/api/items/[redacted]', status: 401 },
      {
        method: 'HEAD',
        path: '/api/sessions/access-token/[redacted]/records',
        status: null,
      },
      { method: 'POST', path: '/api/search', status: 401 },
    ],
    omitted: 0,
  });
  assert.doesNotMatch(
    JSON.stringify(result),
    /TOPSECRET|SECRET_VALUE|access_token=|filter=/u,
  );
});

test('same-URL pre-action failure is not misattributed to a new action request', () => {
  const url = 'https://app.example/api/list';
  const rows = [
    requestStart({ at: at(-2_000), url, requestId: 'before-action' }),
    requestStart({ at: at(-20), url, requestId: 'action-request' }),
    entry({ at: at(-1), url, requestId: 'action-request', status: 503 }),
  ];
  assert.deepEqual(collectActionReadFailures(rows, now - 100, now), {
    items: [{ method: 'GET', path: '/api/list', status: 503 }],
    omitted: 0,
  });
});

test('known idle-poll signatures are excluded with an omission count', () => {
  const idleUrl = 'https://app.example/api/refresh?scope=unread';
  const failures = [
    requestStart({ url: idleUrl, idlePolling: true }),
    entry({ url: idleUrl, idlePolling: true }),
    ...Array.from({ length: 7 }, (_, index) => {
      const url = `https://app.example/api/list/${index}`;
      return [requestStart({ url }), entry({ status: 500, url })];
    }).flat(),
  ];
  const result = collectActionReadFailures(failures, now - 100, now);
  assert.equal(result.items.length, 5);
  assert.equal(result.omitted, 2);
  assert.ok(
    result.items.every((failure) => failure.path.startsWith('/api/list/')),
  );
});

test('idle poll exclusions require a repeated same-page signature within one minute', () => {
  const originalNow = Date.now;
  let clock = now;
  Date.now = () => clock;
  try {
    const page = { url: () => 'https://app.example/list' };
    const otherPage = { url: () => 'https://app.example/other' };
    const marked = [];
    const session = Object.assign(Object.create(BrowserSessionImpl.prototype), {
      taskDataReleased: false,
      isClosed: false,
      privateAuthentication: false,
      toolExecutionInProgress: false,
      policy: { checkActivePageOrigin: () => ({ allowed: true }) },
      recorder: {
        redactAuthenticationText: (value) => value,
        markIdlePollingRequest: (request) => marked.push(request),
      },
      pageIdsByPage: new WeakMap([
        [page, 'page-a'],
        [otherPage, 'page-b'],
      ]),
      pendingIdleRequestsByPage: new Map(),
      idlePollingSignatures: new Set(),
      idlePollingCountsByPage: new Map(),
    });
    const request = (url = 'https://app.example/api/list?_ts=1') => ({
      resourceType: () => 'xhr',
      method: () => 'GET',
      url: () => url,
    });
    const first = request();
    session.recordIdlePollingRequest(page, first);
    assert.deepEqual(marked, []);
    const tooLong = request(
      `https://app.example/api/list?filter=${'x'.repeat(600)}`,
    );
    session.recordIdlePollingRequest(page, tooLong);
    assert.equal(
      session.idlePollingCountsByPage.has('page-a'),
      true,
      'the valid signature remains bounded after rejecting an oversized one',
    );
    assert.equal(
      session.idlePollingCountsByPage
        .get('page-a')
        .has(normalizePollingSignature('GET', tooLong.url())),
      false,
      'unbounded signatures are not retained in session state',
    );
    clock += 100;
    const second = request();
    session.recordIdlePollingRequest(page, second);
    assert.deepEqual(marked, [first, second]);
    const otherTab = request('https://app.example/api/other-tab');
    session.recordIdlePollingRequest(otherPage, otherTab);
    assert.equal(marked.includes(otherTab), false);
    clock += 60_001;
    const afterWindow = request();
    session.recordIdlePollingRequest(page, afterWindow);
    assert.equal(marked.includes(afterWindow), false);
  } finally {
    Date.now = originalNow;
  }
});

test('during a tool a request on the established polling cadence is marked idle at once; other requests are not', () => {
  const originalNow = Date.now;
  let clock = now;
  Date.now = () => clock;
  try {
    const page = { url: () => 'https://app.example/list' };
    const pageId = 'page-a';
    const signature = normalizePollingSignature(
      'GET',
      'https://app.example/api/poll?_ts=1',
    );
    const marked = [];
    const session = Object.assign(Object.create(BrowserSessionImpl.prototype), {
      taskDataReleased: false,
      isClosed: false,
      privateAuthentication: false,
      toolExecutionInProgress: true,
      policy: { checkActivePageOrigin: () => ({ allowed: true }) },
      recorder: {
        redactAuthenticationText: (value) => value,
        markIdlePollingRequest: (request) => marked.push(request),
      },
      pageIdsByPage: new WeakMap([[page, pageId]]),
      idlePollingCountsByPage: new Map([
        [
          pageId,
          new Map([
            [signature, { count: 3, lastAt: now - 80, intervalMs: 100 }],
          ]),
        ],
      ]),
      pendingIdleRequestsByPage: new Map(),
      idlePollingSignatures: new Set(),
    });
    const request = (url) => ({
      resourceType: () => 'xhr',
      method: () => 'GET',
      url: () => url,
    });
    const pollFirst = request('https://app.example/api/poll?_ts=4');
    session.recordIdlePollingRequest(page, pollFirst);
    assert.deepEqual(marked, [pollFirst]);
    clock += 100;
    const pollSecond = request('https://app.example/api/poll?_ts=5');
    session.recordIdlePollingRequest(page, pollSecond);
    assert.deepEqual(marked, [pollFirst, pollSecond]);
    clock += 10;
    const offCadence = request('https://app.example/api/poll?_ts=6');
    session.recordIdlePollingRequest(page, offCadence);
    assert.deepEqual(
      marked,
      [pollFirst, pollSecond],
      'a same-route request off the cadence stays visible',
    );
    const search = request('https://app.example/api/search');
    session.recordIdlePollingRequest(page, search);
    assert.deepEqual(marked, [pollFirst, pollSecond]);
  } finally {
    Date.now = originalNow;
  }
});

test('BrowserSession excludes only the idle request instance, not a later same-endpoint action request', () => {
  const url = 'https://app.example/api/list';
  const page = {};
  const pageId = 'page-1';
  const idleFailure = entry({ url, status: 401, idlePolling: true });
  const actionFailure = entry({ url, status: 500, idlePolling: false });
  const rows = [
    requestStart({ url, idlePolling: true }),
    idleFailure,
    requestStart({ at: at(-20), url, idlePolling: false }),
    actionFailure,
  ];
  const session = Object.assign(Object.create(BrowserSessionImpl.prototype), {
    taskDataReleased: false,
    privateAuthentication: false,
    tabs: { getPageById: (id) => (id === pageId ? page : undefined) },
    recorder: {
      getRawNetworkForPages: (pages) => {
        assert.deepEqual(pages, [page]);
        return rows;
      },
    },
  });
  assert.deepEqual(session.getActionReadFailures(now - 100, now, [pageId]), {
    items: [{ method: 'GET', path: '/api/list', status: 500 }],
    omitted: 0,
  });
});

test('network-level read failures are represented without URLs, queries or fragments', () => {
  assert.deepEqual(
    collectActionReadFailures(
      [
        requestStart({
          url: 'https://app.example/api/list?token=secret#fragment',
        }),
        entry({
          status: null,
          failed: true,
          url: 'https://app.example/api/list?token=secret#fragment',
        }),
      ],
      now - 100,
      now,
    ),
    {
      items: [{ method: 'GET', path: '/api/list', status: null }],
      omitted: 0,
    },
  );
  assert.equal(safeReadFailurePath('not a URL'), '');
  assert.equal(
    safeReadFailurePath('https://app.example/api/keys/AbCdEfGhIjKlMnOp'),
    '/api/keys/[redacted]',
  );
  assert.equal(
    safeReadFailurePath('https://app.example/api/sessions/abc123'),
    '/api/sessions/[redacted]',
  );
  assert.equal(
    safeReadFailurePath('https://app.example/api/items/token=short-secret'),
    '/api/items/[redacted]',
  );
  assert.equal(
    safeReadFailurePath('https://app.example/api/password/SECRET123'),
    '/api/password/[redacted]',
  );
  assert.equal(
    safeReadFailurePath('https://app.example/api/bearer/ABCD1234'),
    '/api/bearer/[redacted]',
  );
  assert.equal(
    safeReadFailurePath('https://app.example/api/auth/code/short123'),
    '/api/auth/code/[redacted]',
  );
  assert.equal(
    safeReadFailurePath('https://app.example/api/id/short123'),
    '/api/id/[redacted]',
  );
  assert.equal(
    safeReadFailurePath('https://app.example/api/session-id/short123'),
    '/api/session-id/[redacted]',
  );
  assert.equal(
    safeReadFailurePath('https://app.example/api/sessions%2Fabc123'),
    '/api/sessions/[redacted]',
  );
});
