import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { SessionRecorder } from '../dist/recorder.js';

const identity = () => ({
  projectId: randomUUID(),
  runId: randomUUID(),
  taskId: randomUUID(),
});

function page() {
  const context = new EventEmitter();
  context.isClosed = () => false;
  return Object.assign(new EventEmitter(), {
    context: () => context,
    isClosed: () => false,
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fakeDownload({
  url = 'https://user:pass@download.fixture.test/report.csv?token=secret&view=summary#private',
  filename = 'report.csv',
  failure = Promise.resolve(null),
} = {}) {
  let deleted = false;
  return {
    url: () => url,
    suggestedFilename: () => filename,
    failure: () => failure,
    async delete() {
      deleted = true;
    },
    path() {
      assert.fail('download bytes/path must never be read');
    },
    createReadStream() {
      assert.fail('download bytes must never be read');
    },
    wasDeleted: () => deleted,
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('records a completed download with redacted display URL and deletes its temporary file', async () => {
  const recorder = new SessionRecorder(identity());
  const source = page();
  recorder.attachToPage(source);
  const download = fakeDownload();
  source.emit('download', download);

  const [note] = await recorder.takeDownloads(source);
  assert.deepEqual(note, {
    suggestedFilename: 'report.csv',
    url: 'https://download.fixture.test/report.csv?token=[redacted]&view=summary',
    status: 'completed',
    failureReason: null,
  });
  assert.equal(download.wasDeleted(), true);
  assert.deepEqual(await recorder.takeDownloads(source), []);
});

test('reports a started download once and emits its terminal completion on a later observation', async () => {
  const recorder = new SessionRecorder(identity());
  const source = page();
  recorder.attachToPage(source);
  const transfer = deferred();
  const download = fakeDownload({ failure: transfer.promise });
  source.emit('download', download);

  const [started] = await recorder.takeDownloads(source, 0);
  assert.equal(started.status, 'started');
  assert.deepEqual(await recorder.takeDownloads(source, 0), []);

  transfer.resolve(null);
  await flush();
  const [completed] = await recorder.takeDownloads(source, 0);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.suggestedFilename, 'report.csv');
  assert.equal(download.wasDeleted(), true);
});

test('reports a failed download with a sanitized reason and never exposes private URL credentials', async () => {
  const recorder = new SessionRecorder(identity());
  recorder.rememberAuthenticationValue('Secret_Abc');
  const source = page();
  recorder.attachToPage(source);
  const download = fakeDownload({
    failure: Promise.resolve('net::ERR_FAILED?token=Secret_Abc'),
  });
  source.emit('download', download);

  const [note] = await recorder.takeDownloads(source);
  assert.equal(note.status, 'failed');
  assert.equal(note.failureReason.includes('Secret_Abc'), false);
  assert.match(note.failureReason, /net::ERR_FAILED/);
  assert.equal(note.url.includes('user'), false);
  assert.equal(note.url.includes('pass'), false);
  assert.equal(note.url.includes('#private'), false);
  assert.equal(note.url.includes('secret'), false);
  assert.equal(download.wasDeleted(), true);
});

test('private authentication discards and cleans download events without exposing evidence', async () => {
  const recorder = new SessionRecorder(identity());
  const source = page();
  recorder.attachToPage(source);
  recorder.beginPrivateAuthentication();
  const download = fakeDownload();
  source.emit('download', download);
  await flush();

  assert.deepEqual(await recorder.takeDownloads(source), []);
  assert.equal(download.wasDeleted(), true);
});
