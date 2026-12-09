import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { BrowserManager } from '../dist/index.js';

class FakePage extends EventEmitter {
  closed = false;

  isClosed() {
    return this.closed;
  }

  url() {
    return 'about:blank';
  }

  frames() {
    return [];
  }

  async evaluate() {}

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}

class FakeContext extends EventEmitter {
  closed = false;
  pagesList = [];

  async newPage() {
    const page = new FakePage();
    this.pagesList.push(page);
    return page;
  }

  pages() {
    return this.pagesList;
  }

  async exposeBinding() {}

  async addInitScript() {}

  async close() {
    if (this.closed) return;
    this.closed = true;
    await Promise.all(this.pagesList.map((page) => page.close()));
    this.emit('close');
  }
}

class FakeBrowser extends EventEmitter {
  connected = true;

  isConnected() {
    return this.connected;
  }

  async newContext() {
    return new FakeContext();
  }

  async close() {
    this.connected = false;
    this.emit('disconnected');
  }
}

function identity(sessionId) {
  return {
    sessionId,
    projectId: randomUUID(),
    runId: randomUUID(),
    taskId: randomUUID(),
    mode: 'non_submitting',
    enableRecording: true,
  };
}

function fakeAssetResponse(url) {
  const request = {
    method: () => 'GET',
    resourceType: () => 'image',
    redirectedFrom: () => null,
  };
  return {
    request: () => request,
    url: () => url,
    status: () => 200,
    headers: () => ({ 'content-type': 'image/png' }),
    body: async () => Buffer.from('recorded-image-bytes'),
  };
}

function recordSessionResources(session, context, page, index) {
  const secret = `session-secret-${index}-long-enough`;
  session.rememberAuthenticationValue(secret);
  for (let version = 0; version < 18; version += 1) {
    session.rememberSessionStorageValues('https://example.test', [
      { name: 'access_token', value: `${secret}-${version}` },
    ]);
  }
  session.addRrwebEvents([
    {
      type: 3,
      timestamp: Date.now(),
      data: { text: `rrweb-${index}` },
    },
  ]);
  session.currentSnapshot = { snapshotId: `snapshot-${index}` };

  page.emit('console', {
    text: () => `console-${index}`,
    type: () => 'log',
  });
  page.emit('request', {
    url: () => `https://example.test/request-${index}`,
    method: () => 'GET',
    resourceType: () => 'xhr',
    failure: () => null,
  });
  context.emit(
    'response',
    fakeAssetResponse(`https://example.test/${index}.png`),
  );
}

function assertTaskResourcesReleased(session, secret) {
  assert.equal(session.rrwebEvents.length, 0, 'rrweb events are released');
  assert.equal(session.rrwebRawBytes, 0, 'rrweb byte accounting is reset');
  assert.equal(
    session.currentSnapshot,
    null,
    'the current snapshot is released',
  );
  assert.equal(session.replayAssets.snapshot().files.length, 0);
  assert.equal(session.replayAssets.snapshot().urls.length, 0);
  assert.equal(session.recorder.getRawConsole().length, 0);
  assert.equal(session.recorder.getRawNetwork().length, 0);
  assert.equal(session.recorder.getRecordingConsoleEntries().length, 0);
  assert.equal(session.recorder.getRecordingNetworkEntries().length, 0);
  assert.equal(session.recorder.redactAuthenticationText(secret), secret);
  assert.equal(session.nonSessionAuthenticationValues.size, 0);
  assert.equal(session.sensitiveAuthenticationValues.length, 0);
  assert.equal(session.sessionStorageKeysByOrigin.size, 0);
  assert.equal(session.sessionStorageValuesByOrigin.size, 0);
  assert.equal(session.sessionStorageHistoryByOrigin.size, 0);
  assert.equal(session.screenshotMaskOrigins.size, 0);

  session.rememberAuthenticationValue('late-authentication-value');
  session.rememberSessionStorageValues('https://example.test', [
    { name: 'access_token', value: 'late-session-storage-value' },
  ]);
  session.addRrwebEvents([
    { type: 3, timestamp: Date.now(), data: { text: 'late-event' } },
  ]);
  assert.equal(session.nonSessionAuthenticationValues.size, 0);
  assert.equal(session.sessionStorageKeysByOrigin.size, 0);
  assert.equal(session.rrwebEvents.length, 0);
}

test('closing each of 25 recorded sessions removes manager and task resources', async () => {
  const browser = new FakeBrowser();
  const manager = new BrowserManager({ launchBrowser: async () => browser });
  try {
    for (let index = 0; index < 25; index += 1) {
      const session = await manager.createSession(
        identity(`lifecycle-${index}`),
      );
      const context = session.getContext();
      const page = session.getPage();
      const secret = `session-secret-${index}-long-enough`;
      recordSessionResources(session, context, page, index);
      await session.replayAssets.settle();

      assert.equal(manager.sessions.size, 1);
      assert.equal(session.rrwebEvents.length, 1);
      assert.equal(session.recorder.getRawConsole().length, 1);
      assert.equal(session.recorder.getRawNetwork().length, 1);
      assert.equal(session.replayAssets.snapshot().files.length, 1);

      await session.close();
      await session.close();

      assert.equal(manager.sessions.size, 0, 'closed session is not retained');
      assertTaskResourcesReleased(session, secret);
    }
  } finally {
    await manager.close();
  }
});

test('a stale session close does not remove its replacement from the manager', async () => {
  const browser = new FakeBrowser();
  const manager = new BrowserManager({ launchBrowser: async () => browser });
  try {
    const stale = await manager.createSession(identity('reused-id'));
    const replacement = await manager.createSession(identity('reused-id'));
    assert.equal(manager.sessions.get('reused-id'), replacement);

    await stale.close();
    assert.equal(manager.sessions.get('reused-id'), replacement);
    await replacement.close();
    assert.equal(manager.sessions.size, 0);
  } finally {
    await manager.close();
  }
});

test('late download completion after session cleanup does not repopulate recorder queues', async () => {
  const browser = new FakeBrowser();
  const manager = new BrowserManager({ launchBrowser: async () => browser });
  try {
    const session = await manager.createSession(identity('delayed-download'));
    const page = session.getPage();
    let resolveFailure;
    const failure = new Promise((resolve) => {
      resolveFailure = resolve;
    });
    const download = {
      suggestedFilename: () => 'delayed.csv',
      url: () => 'https://example.test/delayed.csv',
      failure: () => failure,
      async delete() {},
    };

    page.emit('download', download);
    const pending = session.recorder.pendingDownloads.get(page);
    assert.ok(pending?.size === 1, 'download task is pending');
    const [task] = pending;
    assert.equal(
      session.recorder.takeQueuedDownloads(page)[0].status,
      'started',
    );

    await session.close();
    assert.equal(session.recorder.downloadQueues.get(page), undefined);
    assert.equal(session.recorder.pendingDownloads.get(page), undefined);

    resolveFailure(null);
    await task;

    assert.equal(session.recorder.downloadQueues.get(page), undefined);
    assert.equal(session.recorder.pendingDownloads.get(page), undefined);
    assert.equal(pending.size, 0, 'the old pending set releases its task');
  } finally {
    await manager.close();
  }
});
