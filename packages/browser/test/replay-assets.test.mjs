// Which responses a recording keeps for its replay, without a browser: the
// collector listens to context 'response' events, so a fake context is enough.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { ReplayAssetCollector, replayAssetMediaType } from '../dist/index.js';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function fakeResponse({
  url,
  body,
  resourceType = 'image',
  contentType = 'image/png',
  status = 200,
  method = 'GET',
  redirectedFrom = null,
  contentLength,
}) {
  const request = {
    method: () => method,
    resourceType: () => resourceType,
    url: () => url,
    redirectedFrom: () => redirectedFrom,
  };
  return {
    request: () => request,
    url: () => url,
    status: () => status,
    headers: () => ({
      ...(contentType ? { 'content-type': contentType } : {}),
      ...(contentLength !== undefined
        ? { 'content-length': String(contentLength) }
        : {}),
    }),
    body: async () => Buffer.from(body),
  };
}

function collector(options = {}) {
  const context = new EventEmitter();
  const assets = new ReplayAssetCollector({
    isSensitiveUrl: (url) => url.includes('secret-token'),
    ...options,
  });
  assets.attach(context);
  return { context, assets };
}

test('media types: declared types, aliases, and generic bytes by extension', () => {
  assert.equal(
    replayAssetMediaType('image/png', 'http://t/a.png', 'image'),
    'image/png',
  );
  assert.equal(
    replayAssetMediaType('image/jpg', 'http://t/a.jpg', 'image'),
    'image/jpeg',
  );
  // 114 serves its fonts as application/octet-stream.
  assert.equal(
    replayAssetMediaType(
      'application/octet-stream',
      'http://t/assets/YouSheBiaoTiHei.ttf',
      'font',
    ),
    'font/ttf',
  );
  assert.equal(
    replayAssetMediaType(
      'font/woff2; charset=binary',
      'http://t/i.woff2',
      'font',
    ),
    'font/woff2',
  );
  assert.equal(
    replayAssetMediaType(
      'text/css; charset=utf-8',
      'http://t/a.css',
      'stylesheet',
    ),
    'text/css',
  );
  // A stylesheet must say text/css; a script, a document or HTML never passes.
  assert.equal(
    replayAssetMediaType('text/plain', 'http://t/a.css', 'stylesheet'),
    null,
  );
  assert.equal(
    replayAssetMediaType('text/html', 'http://t/a.png', 'image'),
    null,
  );
  assert.equal(
    replayAssetMediaType('application/javascript', 'http://t/a.js', 'script'),
    null,
  );
  // A type that does not fit the request kind is refused.
  assert.equal(
    replayAssetMediaType('text/css', 'http://t/a.css', 'image'),
    null,
  );
});

test('keeps GET 200 images, fonts and stylesheets once per content', async () => {
  const { context, assets } = collector();
  const logo = 'png-bytes';
  context.emit(
    'response',
    fakeResponse({ url: 'http://t/logo.png', body: logo }),
  );
  context.emit(
    'response',
    fakeResponse({ url: 'http://t/copy-of-logo.png', body: logo }),
  );
  context.emit(
    'response',
    fakeResponse({
      url: 'http://t/icons.woff',
      body: 'woff',
      resourceType: 'font',
      contentType: 'application/octet-stream',
    }),
  );
  // Not kept: documents/XHR, non-200, POST, a credential in the URL.
  context.emit(
    'response',
    fakeResponse({
      url: 'http://t/page',
      body: '<html>',
      resourceType: 'document',
      contentType: 'text/html',
    }),
  );
  context.emit(
    'response',
    fakeResponse({ url: 'http://t/missing.png', body: 'x', status: 404 }),
  );
  context.emit(
    'response',
    fakeResponse({ url: 'http://t/post.png', body: 'x', method: 'POST' }),
  );
  context.emit(
    'response',
    fakeResponse({ url: 'http://t/avatar.png?u=secret-token', body: 'avatar' }),
  );
  await assets.settle();
  const snapshot = assets.snapshot();
  assert.deepEqual(snapshot.urls.map((entry) => entry.url).sort(), [
    'http://t/copy-of-logo.png',
    'http://t/icons.woff',
    'http://t/logo.png',
  ]);
  assert.equal(snapshot.files.length, 2, 'the same bytes are kept once');
  const font = snapshot.files.find((file) => file.mediaType === 'font/woff');
  assert.equal(font.sha256, sha('woff'));
  assert.equal(snapshot.skipped, 0);
});

test('a redirected asset is found under the URL the page used', async () => {
  const { context, assets } = collector();
  const first = {
    url: () => 'http://t/old/logo.png',
    redirectedFrom: () => null,
  };
  context.emit(
    'response',
    fakeResponse({
      url: 'http://t/new/logo.png',
      body: 'logo',
      redirectedFrom: first,
    }),
  );
  await assets.settle();
  assert.deepEqual(
    assets
      .snapshot()
      .urls.map((entry) => entry.url)
      .sort(),
    ['http://t/new/logo.png', 'http://t/old/logo.png'],
  );
});

test('caps: one large file and the per-task total are skipped and counted', async () => {
  const { context, assets } = collector({
    maxAssetBytes: 8,
    maxTotalBytes: 12,
  });
  context.emit(
    'response',
    fakeResponse({ url: 'http://t/huge.png', body: 'x'.repeat(20) }),
  );
  context.emit(
    'response',
    fakeResponse({
      url: 'http://t/declared.png',
      body: 'x',
      contentLength: 999,
    }),
  );
  context.emit(
    'response',
    fakeResponse({ url: 'http://t/a.png', body: 'aaaaaaa' }),
  );
  await assets.settle();
  context.emit(
    'response',
    fakeResponse({ url: 'http://t/b.png', body: 'bbbbbbb' }),
  );
  await assets.settle();
  const snapshot = assets.snapshot();
  assert.deepEqual(
    snapshot.urls.map((entry) => entry.url),
    ['http://t/a.png'],
  );
  assert.equal(snapshot.skipped, 3);
});

test('privacy clear invalidates in-flight asset body reads', async () => {
  const { context, assets } = collector();
  let resolveBody;
  const response = fakeResponse({ url: 'http://t/token.svg', body: '' });
  response.body = () =>
    new Promise((resolve) => {
      resolveBody = resolve;
    });
  context.emit('response', response);
  assets.clear();
  resolveBody(Buffer.from('<svg>rotated-secret</svg>'));
  await assets.settle();
  assert.deepEqual(assets.snapshot(), { urls: [], files: [], skipped: 0 });
  context.emit(
    'response',
    fakeResponse({ url: 'http://t/later.svg', body: '<svg />' }),
  );
  await assets.settle();
  assert.deepEqual(assets.snapshot(), { urls: [], files: [], skipped: 0 });
});

test('after stop no new response is kept', async () => {
  const { context, assets } = collector();
  assets.stop();
  context.emit(
    'response',
    fakeResponse({ url: 'http://t/late.png', body: 'late' }),
  );
  await assets.settle();
  assert.equal(assets.snapshot().urls.length, 0);
});
