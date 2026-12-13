import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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

// Exercise the real summary worker and wait for cleanup before observing its
// result. A default observation may legitimately return 'started' under load.
async function completedDownload(recorder, source, download, filePath) {
  const deleted = deferred();
  download.path = async () => filePath;
  const remove = download.delete;
  download.delete = async () => {
    await rm(filePath, { force: true });
    await remove();
    deleted.resolve();
  };
  source.emit('download', download);
  await deleted.promise;
  // Let the recorder finish its post-delete queue update before draining.
  const [note] = await recorder.takeDownloads(source);
  assert.equal(note.status, 'completed');
  return note;
}

test('records a sanitized content summary before deleting the temporary download', async () => {
  const recorder = new SessionRecorder(identity());
  const source = page();
  recorder.attachToPage(source);
  recorder.rememberAuthenticationValue('Secret_Abc');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'localqa-download-test-'));
  const filePath = path.join(dir, 'report.csv');
  await writeFile(filePath, 'name,status\nAlice,active\nnote,Secret_Abc\n');
  const download = fakeDownload();
  try {
    const note = await completedDownload(recorder, source, download, filePath);
    assert.match(note.contentSummary, /report\.csv/u);
    assert.match(note.contentSummary, /识别格式：csv（扩展名匹配）/u);
    assert.match(
      note.contentSummary,
      /行数（含表头）：3；数据行数：2；列数：2/u,
    );
    assert.match(note.contentSummary, /Alice/u);
    assert.equal(note.contentSummary.includes('Secret_Abc'), false);
    assert.equal(download.wasDeleted(), true);
    await assert.rejects(readFile(filePath));
    assert.deepEqual(await recorder.takeDownloads(source), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('credential assignments inside downloaded JSON are redacted with page-caption rules', async () => {
  const recorder = new SessionRecorder(identity());
  const source = page();
  recorder.attachToPage(source);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'localqa-download-json-'));
  const filePath = path.join(dir, 'users.json');
  await writeFile(filePath, '{"password":"Local_Secret_123","ok":true}');
  const download = fakeDownload({ filename: 'users.json' });
  try {
    const note = await completedDownload(recorder, source, download, filePath);
    assert.equal(note.contentSummary.includes('Local_Secret_123'), false);
    assert.match(note.contentSummary, /\[redacted\]/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('reports a started download once and emits its terminal completion on a later observation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const recorder = new SessionRecorder(identity());
  const source = page();
  recorder.attachToPage(source);
  const transfer = deferred();
  const download = fakeDownload({ failure: transfer.promise });
  source.emit('download', download);

  let observed;
  const observation = recorder.takeDownloads(source).then((notes) => {
    observed = notes;
  });
  t.mock.timers.tick(1_499);
  await flush();
  assert.equal(observed, undefined);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(observed?.[0].status, 'started');
  await observation;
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

test('a cleared task skips a late read and still deletes the temporary download', async () => {
  const recorder = new SessionRecorder(identity());
  const source = page();
  recorder.attachToPage(source);
  const transfer = deferred();
  const download = fakeDownload({ failure: transfer.promise });
  let pathReads = 0;
  download.path = async () => {
    pathReads++;
    return '/must-not-be-read';
  };
  source.emit('download', download);
  recorder.clearTaskData();
  transfer.resolve(null);
  await flush();
  assert.equal(pathReads, 0);
  assert.equal(download.wasDeleted(), true);
  assert.deepEqual(await recorder.takeDownloads(source), []);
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
