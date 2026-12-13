import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BrowserSessionImpl,
  compileAuthTextRedactor,
  EMPTY_AUTH_TEXT_REDACTOR,
  inspectActionAudit,
  IterativeValueCursor,
  redactValueSync,
  SessionRecorder,
} from '../dist/index.js';

const ids = () => ({
  projectId: randomUUID(),
  runId: randomUUID(),
  taskId: randomUUID(),
});

function createRecordingSession(extra = {}) {
  const origin = extra.origin ?? 'https://app.example.test';
  const context = new EventEmitter();
  context.pages = () => [page];
  context.close = async () => {};
  const page = new EventEmitter();
  page.url = () => `${origin}/home`;
  page.isClosed = () => false;
  page.context = () => context;
  page.frames = () => [page];
  page.evaluate = async () => {};
  const session = new BrowserSessionImpl(
    randomUUID(),
    {
      ...ids(),
      allowedOrigins: [origin],
      enableRecording: true,
      ...extra.options,
    },
    context,
    page,
    randomUUID(),
    extra.recorder,
  );
  return { session, context, page, origin };
}

function buildLargeDomFullSnapshot({
  nodeCount,
  timestamp,
  secrets,
  encodedSecrets,
}) {
  const children = [];
  for (let i = 0; i < nodeCount; i += 1) {
    const hasRawSecret = secrets.length > 0 && i % 500 === 17;
    const hasEncodedSecret = encodedSecrets.length > 0 && i % 500 === 211;
    const secret = hasRawSecret ? secrets[i % secrets.length] : '';
    const encoded = hasEncodedSecret
      ? encodedSecrets[i % encodedSecrets.length]
      : '';
    const attributes = {
      class: `row-item row-${i % 20}`,
      'data-index': String(i),
      ...(hasRawSecret
        ? {
            [`data-${secret}`]: `attr-${secret}`,
            title: `title ${secret}`,
          }
        : {}),
      ...(hasEncodedSecret
        ? {
            href: `https://app.example.test/item?q=${encoded}`,
          }
        : {}),
    };
    children.push({
      type: 2,
      tagName: 'div',
      id: i * 2 + 10,
      attributes,
      childNodes: [
        {
          type: 3,
          id: i * 2 + 11,
          textContent: hasRawSecret
            ? `Row ${i} token=${secret}`
            : hasEncodedSecret
              ? `Row ${i} encoded=${encoded}`
              : `Row ${i} ordinary content payload for benchmark`,
        },
      ],
    });
  }
  return {
    type: 2,
    timestamp,
    data: {
      node: {
        type: 0,
        id: 1,
        childNodes: [
          {
            type: 2,
            tagName: 'html',
            id: 2,
            attributes: {},
            childNodes: [
              {
                type: 2,
                tagName: 'body',
                id: 3,
                attributes: {},
                childNodes: children,
              },
            ],
          },
        ],
      },
      initialOffset: { top: 0, left: 0 },
    },
  };
}

test('AuthTextRedactor preserves exact semantics: raw, encoded, overlap, raw-over-encoded precedence, case sensitivity, metacharacters, and O(1) short-circuits', () => {
  // Empty set short-circuits to singleton
  assert.equal(compileAuthTextRedactor([]), EMPTY_AUTH_TEXT_REDACTOR);
  assert.equal(compileAuthTextRedactor(['', '']), EMPTY_AUTH_TEXT_REDACTOR);
  const sample = 'unchanged text';
  assert.equal(EMPTY_AUTH_TEXT_REDACTOR.redact(sample), sample);

  // Overlapping raw tokens: longest token must win so no suffix leaks
  const overlap = compileAuthTextRedactor(['secret', 'secret-token-long']);
  assert.equal(overlap.minTokenLength, 'secret'.length);
  assert.equal(overlap.redact('a secret-token-long b secret c'), 'a • b • c');
  // Short string O(1) short-circuit
  assert.equal(overlap.redact('sec'), 'sec');
  // Case sensitivity + exact equality when no hit
  const wrongCase = 'SECRET Secret-Token-Long';
  assert.equal(overlap.redact(wrongCase), wrongCase);

  // Raw vs URL-encoded overlap: 'foo%2Fbar' (len 9) must win over 'foo' (len 3)
  const rawAndEncoded = compileAuthTextRedactor(['foo', 'foo/bar']);
  assert.equal(rawAndEncoded.redact('https://x/foo/bar'), 'https://x/•');
  assert.equal(
    rawAndEncoded.redact('https://x/foo%2Fbar'),
    'https://x/%E2%80%A2',
  );
  assert.equal(rawAndEncoded.redact('https://x/foo'), 'https://x/•');

  // Same string is BOTH a raw value AND another value's URL-encoded form: raw ('•') wins regardless of order
  const orderA = compileAuthTextRedactor(['a/b', 'a%2Fb']);
  const orderB = compileAuthTextRedactor(['a%2Fb', 'a/b']);
  for (const redactor of [orderA, orderB]) {
    assert.equal(redactor.redact('raw=a/b'), 'raw=•');
    assert.equal(redactor.redact('both=a%2Fb'), 'both=•');
    assert.equal(redactor.redact('double=a%252Fb'), 'double=%E2%80%A2');
  }

  // Regex metacharacters matched literally
  const metaSecret = 'p@ss(word)+[1].*$^?\\|{}';
  const metaEncoded = encodeURIComponent(metaSecret);
  const metaRedactor = compileAuthTextRedactor([metaSecret]);
  assert.equal(metaRedactor.redact(`val=${metaSecret}`), 'val=•');
  assert.equal(metaRedactor.redact(`enc=${metaEncoded}`), 'enc=%E2%80%A2');
  assert.equal(metaRedactor.redact('p@ssword1'), 'p@ssword1');
});

test('IterativeValueCursor & redactValueSync preserve unchanged references, redact keys & values, handle __proto__, and estimate JSON bytes accurately', () => {
  const secret = 'tok/123';
  const encoded = encodeURIComponent(secret);
  const redactor = compileAuthTextRedactor([secret]);

  // Empty redactor O(1) returns exact original reference
  const untouched = { a: [1, { b: 'hello' }] };
  assert.equal(redactValueSync(untouched, EMPTY_AUTH_TEXT_REDACTOR), untouched);

  // Non-matching tree returns exact original reference (zero cloning)
  const cleanChild = { tag: 'span', text: 'public-value' };
  const cleanRoot = { list: [cleanChild, 'safe'], meta: { ok: true } };
  assert.equal(redactValueSync(cleanRoot, redactor), cleanRoot);

  // Matching tree clones ONLY the changed ancestor chain and preserves clean sibling refs
  const dirtySibling = {
    [`data-${secret}`]: `hello ${secret} and ${encoded}`,
    normal: 'ok',
  };
  const protoObj = Object.create(null);
  Object.defineProperty(protoObj, '__proto__', {
    value: `proto-${secret}`,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const mixedRoot = {
    clean: cleanChild,
    arr: [cleanChild, dirtySibling],
    proto: protoObj,
  };
  const cursor = new IterativeValueCursor(mixedRoot, redactor, true);
  // Step one node at a time to prove resumability mid-tree
  let slices = 0;
  while (!cursor.done) {
    cursor.step(2);
    slices += 1;
  }
  assert.ok(
    slices > 3,
    'cursor must suspend and resume across small step budgets',
  );
  const result = cursor.getResult();
  assert.equal(result.changed, true);
  const out = result.value;
  assert.notEqual(out, mixedRoot);
  assert.equal(
    out.clean,
    cleanChild,
    'unchanged sibling object keeps exact reference',
  );
  assert.equal(
    out.arr[0],
    cleanChild,
    'unchanged array element keeps exact reference',
  );
  assert.deepEqual(out.arr[1], {
    'data-•': 'hello • and %E2%80%A2',
    normal: 'ok',
  });
  assert.equal(
    Object.getOwnPropertyDescriptor(out.proto, '__proto__')?.value,
    'proto-•',
  );
  assert.equal(Object.getPrototypeOf(out.proto), Object.prototype);

  // Byte estimate matches JSON.stringify length for plain JSON values
  const plain = {
    type: 2,
    timestamp: 1700000000000,
    data: { items: [1, true, false, null, 'hello'], nested: { k: 'v' } },
  };
  const measureCursor = new IterativeValueCursor(
    plain,
    EMPTY_AUTH_TEXT_REDACTOR,
    true,
  );
  const measured = measureCursor.runToCompletion();
  assert.equal(measured.value, plain);
  assert.equal(measured.changed, false);
  assert.equal(measured.bytes, JSON.stringify(plain).length);
});

test('SessionRecorder redaction enforces remember vs sessionStorage length rules, isSensitiveUrl, [REDACTED], and sliding-window rotation', async () => {
  const { session, page, origin } = createRecordingSession();
  try {
    // rememberAuthenticationValue has no minimum length (except empty string)
    session.rememberAuthenticationValue('');
    session.rememberAuthenticationValue('abc');
    assert.equal(session.recorder.redactAuthenticationText('id=abc'), 'id=•');
    assert.equal(session.recorder.redactAuthenticationText('id=xyz'), 'id=xyz');

    // Console recording uses strict redacted === rawText to switch to '[REDACTED]'
    page.emit('console', { type: () => 'log', text: () => 'safe message' });
    page.emit('console', { type: () => 'log', text: () => 'leaked abc value' });
    const consoleEntries = session.recorder.getRecordingConsoleEntries();
    assert.equal(consoleEntries[0].text, 'safe message');
    assert.equal(consoleEntries[1].text, '[REDACTED]');

    // isSensitiveUrl depends on redactAuthenticationText(url) !== url
    assert.equal(
      session.recorder.redactAuthenticationText(`${origin}/clean`) !==
        `${origin}/clean`,
      false,
    );
    assert.equal(
      session.recorder.redactAuthenticationText(`${origin}/u/abc`) !==
        `${origin}/u/abc`,
      true,
    );

    // sessionStorage tracks only length >= 8, and sliding window = 16
    session.rememberSessionStorageValues(origin, [
      { name: 'tok', value: '1234567' },
    ]);
    assert.equal(
      session.recorder.redactAuthenticationText('1234567'),
      '1234567',
    );

    const firstToken = 'window-token-0000-initial';
    session.rememberSessionStorageValues(origin, [
      { name: 'tok', value: firstToken },
    ]);
    session.addRrwebEvents([
      {
        type: 3,
        timestamp: 1000,
        data: { text: `while-active ${firstToken}` },
      },
    ]);

    // Rotate 16 newer tokens so firstToken slides out of the 16-entry window
    for (let i = 1; i <= 16; i += 1) {
      session.rememberSessionStorageValues(origin, [
        {
          name: 'tok',
          value: `window-token-${String(i).padStart(4, '0')}-rotated`,
        },
      ]);
    }

    // Slid-out firstToken must NOT redact future text or future rrweb events
    assert.equal(
      session.recorder.redactAuthenticationText(firstToken),
      firstToken,
    );
    session.addRrwebEvents([
      {
        type: 3,
        timestamp: 2000,
        data: { text: `after-eviction ${firstToken}` },
      },
    ]);

    // Late secret registered AFTER events were added must redact historical rrweb events before getRecording returns
    const lateSecret = 'late-discovered-secret+/99';
    session.addRrwebEvents([
      {
        type: 3,
        timestamp: 3000,
        data: {
          text: `historical ${lateSecret} ${encodeURIComponent(lateSecret)}`,
        },
      },
    ]);
    session.rememberAuthenticationValue(lateSecret);

    const recording = await session.getRecording();
    assert.ok(recording);
    assert.equal(recording.events.length, 3);
    assert.equal(recording.events[0].data.text, 'while-active •');
    assert.equal(recording.events[1].data.text, `after-eviction ${firstToken}`);
    assert.equal(recording.events[2].data.text, 'historical • %E2%80%A2');
  } finally {
    await session.close();
  }
});

test('refreshAuthenticationValues skips historical rescan when addedValues is empty and redacts mid-flight intake events when new secrets arrive', async () => {
  const { session, origin } = createRecordingSession();
  try {
    const initialSecret = 'initial-session-secret-01';
    session.rememberSessionStorageValues(origin, [
      { name: 'tok', value: initialSecret },
    ]);
    session.addRrwebEvents([
      { type: 3, timestamp: 1000, data: { text: 'ordinary event' } },
    ]);
    const before = (await session.getRecording()).events[0].data;

    // Removing the sessionStorage value via a short value yields addedValues.length === 0
    session.rememberSessionStorageValues(origin, [
      { name: 'tok', value: 'short' },
    ]);
    assert.equal(session.rrwebQueuedRescanValues.size, 0);
    assert.equal(session.rrwebActiveRescan, null);
    assert.equal(session.rrwebEvents[0].data, before);

    // Enqueue a large event so it suspends mid-traversal in rrwebCurrentIntake,
    // THEN register a brand-new secret synchronously before the first setImmediate slice completes!
    const midFlightSecret = 'midflight-secret-token/abc';
    const bigEvent = buildLargeDomFullSnapshot({
      nodeCount: 3000,
      timestamp: 2000,
      secrets: [midFlightSecret],
      encodedSecrets: [encodeURIComponent(midFlightSecret)],
    });
    session.addRrwebEvents([bigEvent]);
    assert.ok(
      session.rrwebCurrentIntake !== null,
      'large event must suspend mid-traversal instead of blocking synchronously',
    );
    session.rememberAuthenticationValue(midFlightSecret);

    const recording = await session.getRecording();
    const serialized = JSON.stringify(recording.events);
    assert.equal(serialized.includes(midFlightSecret), false);
    assert.equal(
      serialized.includes(encodeURIComponent(midFlightSecret)),
      false,
    );
    assert.equal(recording.events.length, 2);

    // Queued batch B2 arrives while evictedToken is active; before B2 starts,
    // 16 rotations evict evictedToken from the sliding window. B2 must still
    // redact evictedToken, while B3 arriving AFTER eviction must not.
    const evictedToken = 'queued-batch-evicted-token-00';
    session.rememberSessionStorageValues(origin, [
      { name: 'rot', value: evictedToken },
    ]);
    session.addRrwebEvents([
      buildLargeDomFullSnapshot({
        nodeCount: 2500,
        timestamp: 3000,
        secrets: [evictedToken],
        encodedSecrets: [],
      }),
    ]);
    session.addRrwebEvents([
      {
        type: 3,
        timestamp: 3100,
        data: { text: `queued-before-eviction ${evictedToken}` },
      },
    ]);
    assert.ok(session.rrwebPendingBatches.length >= 1);
    for (let i = 1; i <= 16; i += 1) {
      session.rememberSessionStorageValues(origin, [
        {
          name: 'rot',
          value: `queued-batch-newer-token-${String(i).padStart(2, '0')}`,
        },
      ]);
    }
    session.addRrwebEvents([
      {
        type: 3,
        timestamp: 3200,
        data: { text: `arrived-after-eviction ${evictedToken}` },
      },
    ]);
    const recording2 = await session.getRecording();
    const b2 = recording2.events.find((e) => e.timestamp === 3100);
    const b3 = recording2.events.find((e) => e.timestamp === 3200);
    assert.equal(b2?.data?.text, 'queued-before-eviction •');
    assert.equal(b3?.data?.text, `arrived-after-eviction ${evictedToken}`);
  } finally {
    await session.close();
  }
});

test('close() and beginPrivateAuthentication() increment generation and cancel in-flight sliced rrweb work immediately', async () => {
  const { session } = createRecordingSession();
  const bigEvent = buildLargeDomFullSnapshot({
    nodeCount: 4000,
    timestamp: 1000,
    secrets: ['cancel-secret-123456'],
    encodedSecrets: [],
  });
  session.rememberAuthenticationValue('cancel-secret-123456');
  session.addRrwebEvents([bigEvent]);
  assert.ok(session.rrwebCurrentIntake !== null);
  const genBeforeAuth = session.rrwebGeneration;

  session.beginPrivateAuthentication();
  assert.ok(session.rrwebGeneration > genBeforeAuth);
  assert.equal(session.rrwebCurrentIntake, null);
  assert.equal(session.rrwebPendingBatches.length, 0);
  assert.equal(session.rrwebSliceHandle, null);
  assert.equal(session.rrwebEvents.length, 0);

  // Let a few event loop ticks pass to verify cancelled work does not commit
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.rrwebEvents.length, 0);

  // Now verify close() cancels in-flight work as well
  session.endPrivateAuthentication();
  session.pauseRecordingAfterPrivateAuthentication = false;
  session.dropRrwebThroughTimestamp = 0;
  session.addRrwebEvents([bigEvent]);
  assert.ok(session.rrwebCurrentIntake !== null);
  const genBeforeClose = session.rrwebGeneration;
  await session.close();
  assert.ok(session.rrwebGeneration > genBeforeClose);
  assert.equal(session.rrwebCurrentIntake, null);
  assert.equal(session.rrwebSliceHandle, null);
  assert.equal(session.rrwebEvents.length, 0);
  assert.equal(session.rrwebRawBytes, 0);
});

test('maxRecordingBytes stops sliced intake, keeps prefix, and still redacts kept prefix on later secret registration', async () => {
  const lateSecret = 'kept-prefix-late-secret-99';
  const { session } = createRecordingSession({
    options: { maxRecordingBytes: 2500 },
  });
  try {
    session.addRrwebEvents([
      { type: 3, timestamp: 1000, data: { text: `first ${lateSecret}` } },
      buildLargeDomFullSnapshot({
        nodeCount: 200,
        timestamp: 2000,
        secrets: [lateSecret],
        encodedSecrets: [],
      }),
      { type: 3, timestamp: 3000, data: { text: 'dropped-after-cap' } },
    ]);
    // Register secret AFTER overflow batch was queued
    session.rememberAuthenticationValue(lateSecret);

    const recording = await session.getRecording();
    assert.ok(recording);
    assert.equal(recording.status, 'degraded');
    assert.match(recording.error ?? '', /exceeded 2500 bytes/);
    assert.equal(recording.events.length, 2);
    const serialized = JSON.stringify(recording.events);
    assert.equal(serialized.includes(lateSecret), false);
    assert.equal(serialized.includes('dropped-after-cap'), false);
  } finally {
    await session.close();
  }
});

test('large DOM rrweb (>=5,000 nodes + multiple batches + 20 rotating secrets) keeps event-loop delay bounded with zero secret leakage', async (t) => {
  const { session, origin } = createRecordingSession();
  const initialSecrets = Array.from(
    { length: 12 },
    (_, i) => `auth-secret-token-${String(i).padStart(2, '0')}+/val`,
  );
  const rotatedSecrets = Array.from(
    { length: 8 },
    (_, i) => `rotated-session-secret-${String(i).padStart(2, '0')}/xyz`,
  );
  const allSecrets = [...initialSecrets, ...rotatedSecrets];
  const allEncoded = allSecrets.map((v) => encodeURIComponent(v));

  for (const secret of initialSecrets) {
    session.rememberAuthenticationValue(secret);
  }

  const fullSnapshot1 = buildLargeDomFullSnapshot({
    nodeCount: 6000,
    timestamp: 10_000,
    secrets: allSecrets,
    encodedSecrets: allEncoded,
  });
  const fullSnapshot2 = buildLargeDomFullSnapshot({
    nodeCount: 6000,
    timestamp: 20_000,
    secrets: allSecrets,
    encodedSecrets: allEncoded,
  });
  const incrementalBatches = Array.from({ length: 10 }, (_, batchIdx) =>
    Array.from({ length: 60 }, (_, itemIdx) => ({
      type: 3,
      timestamp: 20_000 + batchIdx * 100 + itemIdx,
      data: {
        source: 0,
        adds: [
          {
            node: {
              type: 3,
              textContent:
                itemIdx % 10 === 0
                  ? `mutation ${allSecrets[(batchIdx + itemIdx) % allSecrets.length]} ${allEncoded[(batchIdx + itemIdx) % allEncoded.length]}`
                  : `plain mutation ${batchIdx}-${itemIdx}`,
            },
          },
        ],
      },
    })),
  );

  // This workload often yields fewer than ten timer samples, so p99 is
  // effectively max. Bound every gap by main-thread CPU and report wall time
  // separately: a descheduled process can miss ticks without doing any work.
  function cpuMs() {
    const { user, system } = process.threadCpuUsage();
    return (user + system) / 1000;
  }
  let lastCpu = cpuMs();
  let lastWall = performance.now();
  let maxCpuMs = 0;
  let maxWallMs = 0;
  function sample() {
    const cpu = cpuMs();
    const wall = performance.now();
    maxCpuMs = Math.max(maxCpuMs, cpu - lastCpu);
    maxWallMs = Math.max(maxWallMs, wall - lastWall);
    lastCpu = cpu;
    lastWall = wall;
  }
  let heartbeatTicks = 0;
  const heartbeat = setInterval(() => {
    heartbeatTicks += 1;
    sample();
  }, 10);

  try {
    const tAddStart = cpuMs();
    session.addRrwebEvents([fullSnapshot1]);
    session.addRrwebEvents([fullSnapshot2]);
    for (const batch of incrementalBatches) {
      session.addRrwebEvents(batch);
    }
    const syncAddMs = cpuMs() - tAddStart;
    assert.ok(
      syncAddMs < 25,
      `synchronous addRrwebEvents used ${syncAddMs.toFixed(2)}ms CPU, expected < 25ms`,
    );

    // The first scheduled slice must let another callback run before draining
    // the backlog. The rotation timers alone could tick after a synchronous drain.
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(
      session.hasPendingRrwebWork(),
      'expected rrweb to yield with work pending',
    );

    // Rotate 8 new sessionStorage secrets across multiple ticks, triggering incremental rescans
    let maxSyncRefreshMs = 0;
    for (let i = 0; i < rotatedSecrets.length; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const tRefresh = cpuMs();
      session.rememberSessionStorageValues(origin, [
        { name: 'access_token', value: rotatedSecrets[i] },
      ]);
      const elapsed = cpuMs() - tRefresh;
      if (elapsed > maxSyncRefreshMs) maxSyncRefreshMs = elapsed;
    }
    assert.ok(
      maxSyncRefreshMs < 25,
      `synchronous refreshAuthenticationValues used ${maxSyncRefreshMs.toFixed(2)}ms CPU, expected < 25ms`,
    );

    const recording = await session.getRecording();
    sample(); // Include the tail even if the drain blocked the last timer.
    t.diagnostic(
      `rrweb: ticks=${heartbeatTicks} max CPU gap=${maxCpuMs.toFixed(2)}ms ` +
        `max wall gap=${maxWallMs.toFixed(2)}ms add CPU=${syncAddMs.toFixed(2)}ms refresh CPU=${maxSyncRefreshMs.toFixed(2)}ms`,
    );

    assert.ok(recording);
    assert.equal(recording.events.length, 2 + 10 * 60);
    assert.ok(
      heartbeatTicks >= 3,
      `expected heartbeat timer to keep firing during processing, got ${heartbeatTicks}`,
    );
    assert.ok(
      maxCpuMs < 80,
      `main-thread CPU gap too high: ${maxCpuMs.toFixed(2)}ms, expected < 80ms`,
    );

    // Hard privacy assertion: ZERO raw or URL-encoded secrets remain anywhere
    const serialized = JSON.stringify(recording.events);
    for (const secret of allSecrets) {
      assert.equal(serialized.includes(secret), false, `leaked raw: ${secret}`);
      const enc = encodeURIComponent(secret);
      if (enc !== secret) {
        assert.equal(serialized.includes(enc), false, `leaked encoded: ${enc}`);
      }
    }
  } finally {
    clearInterval(heartbeat);
    await session.close();
  }
});

test('Item 4: screenshot redaction metadata accurately distinguishes not_needed vs applied', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'localqa-p32-shot-'));
  try {
    // 1. Direct SessionRecorder.captureScreenshot default vs explicit option
    const recorder = new SessionRecorder({ ...ids(), artifactsDir: dir });
    const pngBytes = Buffer.from('fake-png-screenshot-bytes');
    const mockRecorderPage = {
      isClosed: () => false,
      context: () => ({ browser: () => ({ isConnected: () => true }) }),
      evaluate: async () => ({ width: 800, height: 600 }),
      screenshot: async () => pngBytes,
    };
    const defaultArtifact = await recorder.captureScreenshot(mockRecorderPage);
    assert.equal(defaultArtifact.redaction, 'not_needed');
    assert.equal(
      defaultArtifact.sha256,
      createHash('sha256').update(pngBytes).digest('hex'),
    );
    assert.deepEqual(
      readFileSync(fileURLToPath(defaultArtifact.contentUrl)),
      pngBytes,
    );

    const appliedDirect = await recorder.captureScreenshot(mockRecorderPage, {
      redaction: 'applied',
    });
    assert.equal(appliedDirect.redaction, 'applied');

    // 2. BrowserSessionImpl.captureScreenshot without sensitive values -> 'not_needed'
    const origin = 'https://app.example.test';
    const context = new EventEmitter();
    context.browser = () => ({ isConnected: () => true });
    context.pages = () => [page];
    context.close = async () => {};
    const page = new EventEmitter();
    page.url = () => `${origin}/dashboard`;
    page.isClosed = () => false;
    page.context = () => context;
    page.frames = () => [page];
    page.evaluate = async (fn, input) => {
      if (fn.toString().includes('scrollWidth')) {
        return { width: 1280, height: 720 };
      }
      const oldWindow = globalThis.window;
      const oldDocument = globalThis.document;
      globalThis.window = {
        addEventListener() {},
        removeEventListener() {},
        setTimeout: () => 1,
        clearTimeout() {},
      };
      globalThis.document = {
        nodeType: 9,
        documentElement: { nodeType: 1, localName: 'html', firstChild: null },
      };
      try {
        return fn(input);
      } finally {
        if (oldWindow === undefined) delete globalThis.window;
        else globalThis.window = oldWindow;
        if (oldDocument === undefined) delete globalThis.document;
        else globalThis.document = oldDocument;
      }
    };
    page.screenshot = async () => pngBytes;

    const session = new BrowserSessionImpl(
      randomUUID(),
      { ...ids(), allowedOrigins: [origin], artifactsDir: dir },
      context,
      page,
      randomUUID(),
    );
    try {
      const noSecretShot = await session.captureScreenshot();
      assert.equal(noSecretShot.redaction, 'not_needed');

      // 3. With sensitive value + trusted frame (+ untrusted child frame hidden) -> 'applied'
      session.rememberAuthenticationValue('screenshot-auth-secret-01');
      let childVisibility = 'visible';
      let childDisposed = false;
      const untrustedChild = {
        url: () => 'https://third-party.example.net/widget',
        parentFrame: () => page,
        frameElement: async () => ({
          evaluate: async (fn, arg) => {
            const host = { style: { visibility: childVisibility } };
            const prev = fn(host, arg);
            childVisibility = host.style.visibility;
            return prev;
          },
          dispose: async () => {
            childDisposed = true;
          },
        }),
      };
      page.frames = () => [page, untrustedChild];
      let visibilityDuringShot = '';
      page.screenshot = async () => {
        visibilityDuringShot = childVisibility;
        return pngBytes;
      };

      const maskedShot = await session.captureScreenshot();
      assert.equal(maskedShot.redaction, 'applied');
      assert.equal(visibilityDuringShot, 'hidden');
      assert.equal(childVisibility, 'visible');
      assert.equal(childDisposed, true);

      // 4. Anomalous opaque page with sensitive value but zero masked/hidden frames -> 'not_needed'
      const opaquePage = new EventEmitter();
      opaquePage.url = () => 'about:blank';
      opaquePage.isClosed = () => false;
      opaquePage.context = () => context;
      opaquePage.frames = () => [opaquePage];
      opaquePage.evaluate = async () => ({ width: 800, height: 600 });
      opaquePage.screenshot = async () => pngBytes;
      const opaqueSession = new BrowserSessionImpl(
        randomUUID(),
        { ...ids(), allowedOrigins: [origin], artifactsDir: dir },
        context,
        opaquePage,
        randomUUID(),
      );
      try {
        opaqueSession.beginPrivateAuthentication();
        opaqueSession.rememberAuthenticationValue('opaque-secret-value-01');
        const opaqueShot = await opaqueSession.captureScreenshot();
        assert.equal(opaqueShot.redaction, 'not_needed');
      } finally {
        await opaqueSession.close();
      }
    } finally {
      await session.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Item 2c: stopTrace async stat+stream sha256, recordActionAuditAsync durability, and monkey-patched sync recordActionAudit compatibility', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'localqa-p32-io-'));
  try {
    // 1. stopTrace async stat + streaming sha256
    const recorder = new SessionRecorder({ ...ids(), artifactsDir: dir });
    const tracePayload = Buffer.alloc(512 * 1024, 0x5a);
    tracePayload.write('localqa-trace-marker', 12345);
    const expectedSha = createHash('sha256').update(tracePayload).digest('hex');
    const fakeContext = {
      tracing: {
        async start() {},
        async stop(opts) {
          if (opts?.path) writeFileSync(opts.path, tracePayload);
        },
      },
    };
    await recorder.startTrace(fakeContext);
    const traceArtifact = await recorder.stopTrace(fakeContext, 'sample.zip');
    assert.ok(traceArtifact);
    assert.equal(traceArtifact.kind, 'trace');
    assert.equal(traceArtifact.status, 'available');
    assert.equal(traceArtifact.bytes, tracePayload.length);
    assert.equal(traceArtifact.sha256, expectedSha);
    assert.equal(traceArtifact.redaction, 'applied');

    // 2. recordActionAuditAsync validates metadata, scrubs reasonCode, and writes inspectable NDJSON
    await assert.rejects(
      () =>
        recorder.recordActionAuditAsync({
          attemptId: randomUUID(),
          tool: 'invalid_secret_tool',
          phase: 'intent',
        }),
      /ACTION_AUDIT_INVALID_METADATA/,
    );
    const attemptId = randomUUID();
    const actionId = randomUUID();
    await recorder.recordActionAuditAsync({
      attemptId,
      tool: 'click',
      phase: 'intent',
      reasonCode: 'SECRET=should_be_scrubbed',
    });
    await recorder.recordActionAuditAsync({
      attemptId,
      tool: 'click',
      phase: 'settlement',
      outcome: 'succeeded',
      reasonCode: 'OK_CODE',
      actionId,
    });
    const auditPath = recorder.getActionAuditPath();
    assert.ok(auditPath);
    const rawAudit = readFileSync(auditPath, 'utf8');
    assert.equal(rawAudit.includes('SECRET='), false);
    assert.equal(rawAudit.includes('UNRECOGNIZED_REASON'), true);
    const recovered = inspectActionAudit(auditPath);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].attemptId, attemptId);
    assert.equal(recovered[0].status, 'settled');
    assert.equal(recovered[0].outcome, 'succeeded');
    assert.equal(recovered[0].actionId, actionId);

    // 3. BrowserSessionImpl uses recordActionAuditAsync by default, and falls back to monkey-patched sync recordActionAudit
    const { session } = createRecordingSession({
      options: { artifactsDir: dir, mode: 'full' },
    });
    try {
      const fakeSnapshot = {
        snapshotId: randomUUID(),
        pageId: session.activePageId,
        stateVersion: 2,
        displayUrl: 'https://app.example.test/home',
        title: 'Home',
        nodes: [],
        consoleSummary: [],
        networkSummary: [],
      };
      let executorRuns = 0;
      session.executor.execute = async () => {
        executorRuns += 1;
        return {
          result: {
            status: 'succeeded',
            reasonCode: 'OK',
            actionId: randomUUID(),
            data: fakeSnapshot,
          },
          snapshot: fakeSnapshot,
        };
      };

      // Default path: invokes recordActionAuditAsync (not sync recordActionAudit)
      const asyncPhases = [];
      const origAsync = session.recorder.recordActionAuditAsync.bind(
        session.recorder,
      );
      session.recorder.recordActionAuditAsync = async (entry) => {
        asyncPhases.push(entry.phase);
        return origAsync(entry);
      };
      const okRes = await session.executeTool({
        name: 'click',
        args: {
          target: {
            snapshotId: randomUUID(),
            pageId: session.activePageId,
            nodeId: 'n1',
          },
        },
      });
      assert.equal(okRes.status, 'succeeded');
      assert.deepEqual(asyncPhases, ['intent', 'settlement']);
      assert.equal(executorRuns, 1);

      // Monkey-patched sync recordActionAudit: invoked instead of async, blocks dispatch on throw
      const syncPhases = [];
      session.recorder.recordActionAudit = (entry) => {
        syncPhases.push(entry.phase);
        throw new Error('MONKEY_PATCH_DISK_FAILURE');
      };
      await assert.rejects(
        () =>
          session.executeTool({
            name: 'click',
            args: {
              target: {
                snapshotId: randomUUID(),
                pageId: session.activePageId,
                nodeId: 'n1',
              },
            },
          }),
        /MONKEY_PATCH_DISK_FAILURE/,
      );
      assert.deepEqual(syncPhases, ['intent']);
      assert.equal(
        executorRuns,
        1,
        'failed intent audit must block browser mutation dispatch',
      );
    } finally {
      await session.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
