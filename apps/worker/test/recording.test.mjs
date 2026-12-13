import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { serializeJsonValueChunked } from '../dist/chunked-json.js';
import { packRrwebRecording } from '../dist/recording.js';

const event = (timestamp, payload = '') => ({
  type: 3,
  data: { source: 0, text: payload },
  timestamp,
});

const chunksToString = (chunks) => {
  if (chunks === null) return undefined;
  return Buffer.isBuffer(chunks)
    ? chunks.toString('utf8')
    : Buffer.concat(chunks).toString('utf8');
};

function makeDomTree(id, depth, breadth) {
  const node = {
    type: 2,
    tagName: depth % 2 === 0 ? 'div' : 'span',
    attributes: {
      id: `node-${id}`,
      class: `item-row active-cell data-col-${id % 10}`,
      'data-testid': `row-${id}`,
      style: 'display:flex;padding:4px 8px;color:#333',
    },
    childNodes: [],
    id,
  };
  if (depth > 0) {
    for (let index = 0; index < breadth; index += 1) {
      node.childNodes.push(
        makeDomTree(id * 10 + index + 1, depth - 1, breadth),
      );
    }
  } else {
    node.childNodes.push({
      type: 3,
      textContent: `Cell value ${id} 中文内容测试 😀`,
      id: id * 10 + 9,
    });
  }
  return node;
}

test('an empty recording is missing, not an empty artifact', async () => {
  const packed = await packRrwebRecording([]);
  assert.equal(packed.status, 'missing');
  assert.equal(packed.bytes, null);
  assert.equal(packed.kept, 0);
  assert.equal(packed.lastTimestamp, null);
});

test('a recording within the cap is gzip JSON of every event', async () => {
  const events = [event(1, 'a'), event(2, 'b')];
  const packed = await packRrwebRecording(events, 1024 * 1024);
  assert.equal(packed.status, 'available');
  assert.equal(packed.kept, 2);
  assert.equal(packed.lastTimestamp, 2);
  assert.ok(packed.bytes);
  assert.deepEqual(JSON.parse(gunzipSync(packed.bytes).toString()), events);
});

test('an over-limit recording keeps the earliest events and is degraded', async () => {
  const events = Array.from({ length: 200 }, (_, index) =>
    event(index + 1, `${index}-${Math.random().toString(36).repeat(6)}`),
  );
  const packed = await packRrwebRecording(events, 1500);
  assert.equal(packed.status, 'degraded');
  assert.ok(packed.kept > 0 && packed.kept < events.length);
  assert.ok(packed.bytes);
  assert.ok(packed.bytes.byteLength <= 1500);
  const saved = JSON.parse(gunzipSync(packed.bytes).toString());
  assert.equal(saved.length, packed.kept);
  assert.deepEqual(saved, events.slice(0, packed.kept));
  assert.match(packed.error, /exceeded 1500 bytes/);
  assert.equal(packed.lastTimestamp, packed.kept);
});

test('an event larger than the cap is not saved', async () => {
  const packed = await packRrwebRecording(
    [event(1, Math.random().toString(36).repeat(1000))],
    100,
  );
  assert.equal(packed.status, 'degraded');
  assert.equal(packed.bytes, null);
  assert.equal(packed.kept, 0);
  assert.equal(packed.lastTimestamp, null);
  assert.match(packed.error, /nothing was saved/);
});

test('chunked JSON serializer matches native JSON.stringify byte-for-byte across JS edge cases', async () => {
  // Control chars \u0000..\u001f + quotes + slashes + Unicode + surrogate pairs + lone surrogates.
  const controlChars = Array.from({ length: 32 }, (_, code) =>
    String.fromCharCode(code),
  ).join('');
  const trickyStrings = [
    controlChars,
    'quote:" backslash:\\ slash:/ tab:\t newline:\n cr:\r',
    '中文日本語한국어العربية',
    'emoji:😀🚀👨‍👩‍👧‍👦',
    'lone high:\ud800 lone low:\udc00 mixed:\ud800😀\udc00\udbff',
    // Place valid surrogate pairs directly across the 32,768-char chunk boundary (both alignments).
    `${'a'.repeat(32_767)}😀${'b'.repeat(32_767)}🚀${'c'.repeat(40_000)}`,
    `${'x'.repeat(32_768)}\ud800${'y'.repeat(32_767)}😀${'z'.repeat(10_000)}`,
  ];

  // Deeply nested DOM-like structure (depth 600) + shared non-circular DAG reference.
  const sharedLeaf = { tag: 'leaf', attrs: { role: 'text', active: true } };
  let deep = { level: 0, shared: [sharedLeaf, sharedLeaf] };
  for (let level = 1; level <= 600; level += 1) {
    deep = { level, child: deep };
  }

  // Null-prototype object, sparse array, boxed primitives, Date, Buffer, Uint8Array, toJSON.
  const nullProto = Object.create(null);
  nullProto.k1 = 'v1';
  nullProto.omitted = undefined;
  const nullProtoWithToJson = Object.create(null);
  nullProtoWithToJson.toJSON = (key) => ({ fromNullProto: key });

  const sparse = [];
  sparse[0] = 'first';
  sparse[3] = 'fourth';

  const protoMutatedNumber = new Number(5);
  Object.setPrototypeOf(protoMutatedNumber, Object.prototype);

  const customNumber = new Number(42);
  customNumber.valueOf = () => 99;
  const customString = new String('hi');
  customString.toString = () => 'override';
  const customBool = new Boolean(false);
  customBool.valueOf = () => true;

  const giantKey = `k_${'a'.repeat(32_767)}😀${'b'.repeat(40_000)}`;
  const hugeKeyObject = { [giantKey]: { ok: true, tail: [1, 2, 3] } };

  let getterCalls = 0;
  const getterObj = {
    get counted() {
      getterCalls += 1;
      return `call-${getterCalls}`;
    },
  };

  const complexPayload = {
    primitives: [null, true, false, 0, -0, 42, -3.14159, 1e21, 1e-7],
    nonFinite: [NaN, Infinity, -Infinity],
    omittedInArray: [
      undefined,
      () => {},
      Symbol('arr'),
      { toJSON: () => undefined },
    ],
    omittedInObject: {
      keep: 1,
      undef: undefined,
      fn: () => {},
      sym: Symbol('obj'),
      toJsonUndef: { toJSON: () => undefined },
      nan: NaN,
      inf: Infinity,
      negInf: -Infinity,
      negZero: -0,
    },
    toJsonTests: {
      propKey: {
        toJSON(k) {
          return `key:${k}`;
        },
      },
      nestedArray: [
        {
          toJSON(k) {
            return `idx:${k}`;
          },
        },
      ],
      nonRecursiveToJson: {
        toJSON() {
          return { inner: 1, toJSON: () => 'must-not-run' };
        },
      },
      validDate: new Date('2026-01-02T03:04:05.678Z'),
      invalidDate: new Date(NaN),
    },
    boxed: {
      num: new Number(7),
      numNaN: new Number(NaN),
      customNumber,
      str: new String('boxed'),
      customString,
      boolTrue: new Boolean(true),
      boolFalse: new Boolean(false),
      customBool,
      protoMutatedNumber,
      boxedSym: Object(Symbol('sym')),
    },
    binary: {
      buf: Buffer.from([1, 2, 3, 255]),
      u8: new Uint8Array([4, 5, 6]),
    },
    nullProto,
    nullProtoWithToJson,
    sparse,
    trickyStrings,
    hugeKeyObject,
    deep,
    proxy: new Proxy({ p: 1, q: undefined }, {}),
    arrayProxy: new Proxy([1, undefined, 2], {}),
    nonEnumerable: Object.defineProperty({ visible: 1 }, 'hidden', {
      value: 2,
      enumerable: false,
    }),
  };

  const expected = JSON.stringify(complexPayload);
  const actual = chunksToString(
    await serializeJsonValueChunked(complexPayload),
  );
  assert.equal(actual, expected);

  // Verify getters are invoked strictly once (never double-read by fast path).
  const getterEncoded = chunksToString(
    await serializeJsonValueChunked(getterObj),
  );
  assert.equal(getterEncoded, '{"counted":"call-1"}');
  assert.equal(getterCalls, 1);

  // Verify top-level omitted values match JSON.stringify returning undefined,
  // while inside packRrwebRecording events[] they become JSON null.
  for (const omitted of [undefined, () => {}, Symbol('top')]) {
    assert.equal(await serializeJsonValueChunked(omitted), null);
  }
  const packedEvents = await packRrwebRecording(
    [
      undefined,
      () => {},
      Symbol('ev'),
      {
        toJSON(k) {
          return { receivedKey: k };
        },
      },
      complexPayload,
    ],
    10 * 1024 * 1024,
  );
  assert.equal(packedEvents.status, 'available');
  assert.equal(packedEvents.kept, 5);
  assert.ok(packedEvents.bytes);
  const gunzipped = gunzipSync(packedEvents.bytes).toString('utf8');
  assert.equal(
    gunzipped,
    JSON.stringify([
      undefined,
      () => {},
      Symbol('ev'),
      {
        toJSON(k) {
          return { receivedKey: k };
        },
      },
      complexPayload,
    ]),
  );

  // Circular reference and BigInt must throw TypeError matching JSON.stringify.
  const circular = { name: 'loop' };
  circular.self = circular;
  await assert.rejects(
    () => serializeJsonValueChunked(circular),
    (err) => err instanceof TypeError && /circular/i.test(err.message),
  );
  await assert.rejects(
    () => packRrwebRecording([circular]),
    (err) => err instanceof TypeError && /circular/i.test(err.message),
  );
  await assert.rejects(
    () => serializeJsonValueChunked({ n: 1n }),
    (err) => err instanceof TypeError && /BigInt/i.test(err.message),
  );
  await assert.rejects(
    () => serializeJsonValueChunked({ n: Object(1n) }),
    (err) => err instanceof TypeError && /BigInt/i.test(err.message),
  );
});

test('maxBytes truncation finds exact maximal prefix, preserves lastTimestamp, and serializes each event once', async () => {
  // Deterministic incompressible payloads so every additional event grows gzip size.
  const makeDeterministicText = (seed, length) => {
    let state = (seed + 1) * 2654435761;
    let out = '';
    for (let index = 0; index < length; index += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      out += String.fromCharCode(33 + (state % 90));
    }
    return out;
  };

  const serializeCounts = new Array(64).fill(0);
  const plainEvents = Array.from({ length: 64 }, (_, index) => ({
    type: 3,
    data: { source: 0, text: makeDeterministicText(index, 220) },
    // Make every 5th event lack a finite timestamp to test tail timestamp scan.
    timestamp: index % 5 === 4 ? Number.NaN : (index + 1) * 100,
  }));
  const spiedEvents = plainEvents.map((ev, index) => ({
    timestamp: ev.timestamp,
    toJSON() {
      serializeCounts[index] += 1;
      return ev;
    },
  }));

  // Pack all 64 events to get exact full compressed size.
  const full = await packRrwebRecording(plainEvents, 10 * 1024 * 1024);
  assert.equal(full.status, 'available');
  assert.equal(full.kept, 64);
  assert.ok(full.bytes);
  const fullSize = full.bytes.byteLength;

  // Exact fullSize fits all events as available.
  const exactFit = await packRrwebRecording(plainEvents, fullSize);
  assert.equal(exactFit.status, 'available');
  assert.equal(exactFit.kept, 64);
  assert.equal(exactFit.error, null);
  assert.equal(exactFit.bytes.byteLength, fullSize);

  // One byte below fullSize must degrade and truncate.
  const oneUnder = await packRrwebRecording(plainEvents, fullSize - 1);
  assert.equal(oneUnder.status, 'degraded');
  assert.ok(oneUnder.kept > 0 && oneUnder.kept < 64);
  assert.ok(oneUnder.bytes.byteLength <= fullSize - 1);
  assert.equal(
    oneUnder.error,
    `rrweb recording exceeded ${fullSize - 1} bytes; saved the earliest ${oneUnder.kept} of 64 events.`,
  );

  // Mid-cap truncation with toJSON spy proves zero re-serialization during binary search.
  const midCap = Math.floor(fullSize * 0.45);
  const degraded = await packRrwebRecording(spiedEvents, midCap);
  assert.equal(degraded.status, 'degraded');
  assert.ok(degraded.kept > 0 && degraded.kept < 64);
  assert.ok(degraded.bytes);
  assert.ok(degraded.bytes.byteLength <= midCap);
  assert.deepEqual(
    JSON.parse(gunzipSync(degraded.bytes).toString('utf8')),
    JSON.parse(JSON.stringify(plainEvents.slice(0, degraded.kept))),
  );
  // Every single event was serialized exactly once despite ~6 binary-search gzip passes.
  assert.ok(
    serializeCounts.every((count) => count === 1),
    `expected every event serialized once, got min=${Math.min(...serializeCounts)} max=${Math.max(...serializeCounts)}`,
  );

  // Confirm kept is maximal: kept + 1 events strictly exceed midCap.
  const oneMore = await packRrwebRecording(
    plainEvents.slice(0, degraded.kept + 1),
    midCap,
  );
  assert.equal(oneMore.status, 'degraded');
  assert.equal(oneMore.kept, degraded.kept);

  // Confirm lastTimestamp skips non-finite tail timestamps.
  let expectedLastTs = null;
  for (let index = degraded.kept - 1; index >= 0; index -= 1) {
    if (Number.isFinite(plainEvents[index].timestamp)) {
      expectedLastTs = plainEvents[index].timestamp;
      break;
    }
  }
  assert.equal(degraded.lastTimestamp, expectedLastTs);

  // Zero / negative cap produces exact degraded no-bytes error semantics.
  for (const tinyCap of [0, -1]) {
    const emptyFit = await packRrwebRecording(plainEvents.slice(0, 2), tinyCap);
    assert.equal(emptyFit.status, 'degraded');
    assert.equal(emptyFit.bytes, null);
    assert.equal(emptyFit.kept, 0);
    assert.equal(emptyFit.lastTimestamp, null);
    assert.equal(
      emptyFit.error,
      `rrweb recording exceeded ${tinyCap} bytes; not even the first event fit and nothing was saved.`,
    );
  }
});

test('large >10MB synthetic rrweb recording with truncation keeps event loop responsive', async (t) => {
  // Construct >13MB raw JSON: 2 giant FullSnapshots (~5.4MB each) + 2MB inline asset
  // string + 4,000 incremental events.
  const fullSnap1 = {
    type: 2,
    timestamp: 1000,
    data: {
      node: makeDomTree(1, 5, 7),
      initialOffset: { left: 0, top: 0 },
    },
  };
  const inlineBigString = {
    type: 3,
    timestamp: 1500,
    data: {
      source: 0,
      inlineStyle:
        'data:text/css;base64,' + 'QUJDREVGR0hJSktMTU5P'.repeat(100_000),
    },
  };
  const makeMixedChunk = (seed, length) => {
    let state = (seed + 17) * 2654435761;
    let out = '';
    for (let index = 0; index < length; index += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      out += String.fromCharCode(48 + (state % 75));
    }
    return out;
  };
  const incremental = Array.from({ length: 4000 }, (_, index) => ({
    type: 3,
    timestamp: 2000 + index,
    data: {
      source: 1,
      positions: [
        {
          x: index % 1280,
          y: (index * 13) % 720,
          id: index,
          timeOffset: -index,
        },
      ],
      note: makeMixedChunk(index, 96),
    },
  }));
  const fullSnap2 = {
    type: 2,
    timestamp: 9000,
    data: {
      node: makeDomTree(2, 5, 7),
      initialOffset: { left: 0, top: 0 },
    },
  };
  const events = [fullSnap1, inlineBigString, ...incremental, fullSnap2];

  // First pack full stream to measure size and verify >10MB raw JSON.
  const fullPacked = await packRrwebRecording(events, 50 * 1024 * 1024);
  assert.equal(fullPacked.status, 'available');
  assert.equal(fullPacked.kept, events.length);
  assert.ok(fullPacked.bytes);
  const rawJsonBytes = gunzipSync(fullPacked.bytes).byteLength;
  assert.ok(
    rawJsonBytes > 10 * 1024 * 1024,
    `expected >10MB raw recording, got ${rawJsonBytes} bytes`,
  );

  // Sample both clocks. Descheduling inflates wall time without consuming
  // main-thread CPU. Include the first and last slices even if no timer fires.
  const truncationCap = Math.floor(fullPacked.bytes.byteLength * 0.6);
  const cpuGaps = [];
  const startedAt = performance.now();
  let lastTick = startedAt;
  let lastCpu = process.threadCpuUsage();
  let maxWallMs = 0;
  function sample() {
    const now = performance.now();
    const cpu = process.threadCpuUsage();
    cpuGaps.push(
      (cpu.user - lastCpu.user + cpu.system - lastCpu.system) / 1000,
    );
    maxWallMs = Math.max(maxWallMs, now - lastTick);
    lastCpu = cpu;
    lastTick = now;
  }
  const heartbeat = setInterval(sample, 5);
  let truncated;
  try {
    truncated = await packRrwebRecording(events, truncationCap);
  } finally {
    clearInterval(heartbeat);
    sample();
  }
  const elapsedMs = lastTick - startedAt;
  const heartbeatTicks = cpuGaps.length - 1;

  assert.equal(truncated.status, 'degraded');
  assert.ok(truncated.kept > 0 && truncated.kept < events.length);
  assert.ok(truncated.bytes);
  assert.ok(truncated.bytes.byteLength <= truncationCap);
  const parsed = JSON.parse(gunzipSync(truncated.bytes).toString('utf8'));
  assert.equal(parsed.length, truncated.kept);
  assert.equal(parsed[0].timestamp, 1000);
  assert.equal(parsed[parsed.length - 1].timestamp, truncated.lastTimestamp);

  cpuGaps.sort((a, b) => a - b);
  const p99Ms = cpuGaps[Math.ceil(cpuGaps.length * 0.99) - 1];
  const maxMs = cpuGaps.at(-1);
  t.diagnostic(
    `>10MB (${(rawJsonBytes / (1024 * 1024)).toFixed(2)} MiB raw) truncated pack: ` +
      `kept=${truncated.kept}/${events.length}, elapsed=${elapsedMs.toFixed(1)}ms, ` +
      `heartbeatTicks=${heartbeatTicks}, max wall gap=${maxWallMs.toFixed(2)}ms, CPU ` +
      `p99=${p99Ms.toFixed(2)}ms max=${maxMs.toFixed(2)}ms`,
  );

  assert.ok(
    heartbeatTicks >= 3,
    `expected concurrent 5ms timer to tick repeatedly during packing, got ${heartbeatTicks}`,
  );
  assert.ok(
    p99Ms < 40,
    `expected main-thread CPU p99 < 40ms, got ${p99Ms.toFixed(2)}ms`,
  );
  // p99 is the responsiveness bound; the single worst slice only guards
  // against a gross stall (one GC on a contended host ran past 200ms).
  assert.ok(
    maxMs < 300,
    `expected main-thread CPU max < 300ms, got ${maxMs.toFixed(2)}ms`,
  );
  // A synchronous wait uses little CPU. Compare with the rest of the pass
  // so the longest gap cannot inflate its own allowance under load.
  const otherMs = elapsedMs - maxWallMs;
  assert.ok(
    maxWallMs < Math.max(150, otherMs / 4),
    `longest heartbeat gap ${maxWallMs.toFixed(2)}ms in ${elapsedMs.toFixed(2)}ms`,
  );
});
