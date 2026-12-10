import { performance } from 'node:perf_hooks';
import { types } from 'node:util';

export type SerializedJsonChunks = Buffer | readonly Buffer[];

export const DEFAULT_JSON_SLICE_BUDGET_MS = 4;

const FLUSH_CHARS = 65_536;
const STRING_CHUNK_CHARS = 32_768;
const FAST_MAX_NODES = 16;
const FAST_MAX_ITEMS = 12;
const FAST_MAX_CHARS = 4_096;
const FAST_EVENT_CHECK_MASK = 63;
const WALK_OPS_CHECK_MASK = 255;

const NULL_BUFFER = Buffer.from('null');

type StackFrame =
  | { kind: 'array'; value: readonly unknown[]; index: number }
  | {
      kind: 'object';
      value: Record<string, unknown>;
      keys: string[];
      index: number;
      wroteAny: boolean;
    }
  | { kind: 'string'; value: string; offset: number }
  | { kind: 'propValue'; value: unknown };

interface SliceClock {
  sliceStart: number;
  budgetMs: number;
  ops: number;
}

const yieldToEventLoop = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

async function yieldIfBudgetExceeded(clock: SliceClock): Promise<void> {
  if (performance.now() - clock.sliceStart >= clock.budgetMs) {
    await yieldToEventLoop();
    clock.sliceStart = performance.now();
  }
}

/**
 * Mirrors ECMA-262 SerializeJSONProperty steps for `toJSON` and boxed
 * primitive unwrapping so chunked traversal matches `JSON.stringify`.
 */
function unwrapJsonValue(rawValue: unknown, key: string): unknown {
  let value = rawValue;
  if (
    (typeof value === 'object' && value !== null) ||
    typeof value === 'bigint'
  ) {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      value = toJSON.call(value, key);
    }
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    types.isBoxedPrimitive(value)
  ) {
    if (types.isNumberObject(value)) return Number(value);
    if (types.isStringObject(value)) return String(value);
    if (types.isBooleanObject(value))
      return Boolean.prototype.valueOf.call(value);
    if (types.isBigIntObject(value)) {
      throw new TypeError('Do not know how to serialize a BigInt');
    }
  }
  return value;
}

/**
 * Bounded, side-effect-free check for small plain values that can safely use
 * native V8 `JSON.stringify` without blocking the event loop or invoking
 * getters/proxies/toJSON twice. Any cycle hits `FAST_MAX_NODES` and falls back
 * to the incremental walker.
 */
function isSmallSafeForNative(
  value: unknown,
  budget: { nodes: number; chars: number },
): boolean {
  if (value === null) return true;
  const kind = typeof value;
  if (
    kind === 'boolean' ||
    kind === 'number' ||
    kind === 'undefined' ||
    kind === 'function' ||
    kind === 'symbol'
  ) {
    return true;
  }
  if (kind === 'string') {
    budget.chars += (value as string).length;
    return budget.chars <= FAST_MAX_CHARS;
  }
  if (kind !== 'object') return false;
  if (++budget.nodes > FAST_MAX_NODES) return false;
  if (types.isProxy(value) || types.isBoxedPrimitive(value)) return false;

  const proto = Object.getPrototypeOf(value) as object | null;
  if (
    proto !== Object.prototype &&
    proto !== Array.prototype &&
    proto !== null
  ) {
    return false;
  }
  if (proto !== null && 'toJSON' in proto) return false;
  if (Object.hasOwn(value as object, 'toJSON')) return false;

  if (Array.isArray(value)) {
    if (value.length > FAST_MAX_ITEMS) return false;
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, index);
      if (!descriptor) {
        if (index in value) return false;
        continue;
      }
      if (descriptor.get || descriptor.set) return false;
      if (!isSmallSafeForNative(descriptor.value, budget)) return false;
    }
    return true;
  }

  const keys = Object.keys(value as Record<string, unknown>);
  if (keys.length > FAST_MAX_ITEMS) return false;
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!;
    budget.chars += key.length;
    if (budget.chars > FAST_MAX_CHARS) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.get || descriptor.set) return false;
    if (!isSmallSafeForNative(descriptor.value, budget)) return false;
  }
  return true;
}

function isOmittedPropertyValue(value: unknown): boolean {
  if (value === null) return false;
  const kind = typeof value;
  return kind === 'undefined' || kind === 'function' || kind === 'symbol';
}

async function serializeSingleValueWithClock(
  rawValue: unknown,
  rootKey: string,
  inArray: boolean,
  clock: SliceClock,
): Promise<SerializedJsonChunks | null> {
  if (isSmallSafeForNative(rawValue, { nodes: 0, chars: 0 })) {
    const encoded = JSON.stringify(rawValue);
    if ((++clock.ops & FAST_EVENT_CHECK_MASK) === 0) {
      await yieldIfBudgetExceeded(clock);
    }
    if (encoded === undefined) {
      return inArray ? NULL_BUFFER : null;
    }
    return Buffer.from(encoded, 'utf8');
  }

  const chunks: Buffer[] = [];
  let pending = '';
  const flush = (): void => {
    if (pending.length > 0) {
      chunks.push(Buffer.from(pending, 'utf8'));
      pending = '';
    }
  };
  const append = (piece: string): void => {
    pending += piece;
    if (pending.length >= FLUSH_CHARS) {
      flush();
    }
  };

  const ancestors = new Set<object>();
  const stack: StackFrame[] = [];

  const pushString = (text: string): void => {
    if (text.length <= STRING_CHUNK_CHARS) {
      append(JSON.stringify(text));
    } else {
      append('"');
      stack.push({ kind: 'string', value: text, offset: 0 });
    }
  };

  const emitUnwrapped = (value: unknown, elementInArray: boolean): boolean => {
    if (value === null) {
      append('null');
      return true;
    }
    const kind = typeof value;
    if (kind === 'boolean') {
      append(value ? 'true' : 'false');
      return true;
    }
    if (kind === 'number') {
      append(Number.isFinite(value as number) ? String(value) : 'null');
      return true;
    }
    if (kind === 'string') {
      pushString(value as string);
      return true;
    }
    if (kind === 'bigint') {
      throw new TypeError('Do not know how to serialize a BigInt');
    }
    if (kind !== 'object') {
      if (elementInArray) {
        append('null');
        return true;
      }
      return false;
    }
    const objectValue = value as object;
    if (ancestors.has(objectValue)) {
      throw new TypeError('Converting circular structure to JSON');
    }
    ancestors.add(objectValue);
    if (Array.isArray(objectValue)) {
      if (objectValue.length === 0) {
        ancestors.delete(objectValue);
        append('[]');
        return true;
      }
      append('[');
      stack.push({ kind: 'array', value: objectValue, index: 0 });
      return true;
    }
    const record = objectValue as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 0) {
      ancestors.delete(objectValue);
      append('{}');
      return true;
    }
    append('{');
    stack.push({
      kind: 'object',
      value: record,
      keys,
      index: 0,
      wroteAny: false,
    });
    return true;
  };

  const rootEmitted = emitUnwrapped(
    unwrapJsonValue(rawValue, rootKey),
    inArray,
  );
  if (!rootEmitted) return null;

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === 'string') {
      const text = frame.value;
      let end = Math.min(frame.offset + STRING_CHUNK_CHARS, text.length);
      if (end < text.length) {
        const last = text.charCodeAt(end - 1);
        const next = text.charCodeAt(end);
        // Never split a valid UTF-16 surrogate pair across chunk boundaries.
        if (
          last >= 0xd800 &&
          last <= 0xdbff &&
          next >= 0xdc00 &&
          next <= 0xdfff
        ) {
          end += 1;
        }
      }
      append(JSON.stringify(text.slice(frame.offset, end)).slice(1, -1));
      frame.offset = end;
      if (frame.offset >= text.length) {
        stack.pop();
        append('"');
      }
      await yieldIfBudgetExceeded(clock);
      continue;
    }

    if (frame.kind === 'propValue') {
      stack.pop();
      append(':');
      emitUnwrapped(frame.value, false);
    } else if (frame.kind === 'array') {
      if (frame.index >= frame.value.length) {
        stack.pop();
        ancestors.delete(frame.value);
        append(']');
      } else {
        const index = frame.index;
        frame.index += 1;
        if (index > 0) append(',');
        emitUnwrapped(unwrapJsonValue(frame.value[index], String(index)), true);
      }
    } else {
      if (frame.index >= frame.keys.length) {
        stack.pop();
        ancestors.delete(frame.value);
        append('}');
      } else {
        const key = frame.keys[frame.index]!;
        frame.index += 1;
        const propValue = unwrapJsonValue(frame.value[key], key);
        if (!isOmittedPropertyValue(propValue)) {
          if (frame.wroteAny) append(',');
          frame.wroteAny = true;
          if (key.length <= STRING_CHUNK_CHARS) {
            append(JSON.stringify(key));
            append(':');
            emitUnwrapped(propValue, false);
          } else {
            stack.push({ kind: 'propValue', value: propValue });
            append('"');
            stack.push({ kind: 'string', value: key, offset: 0 });
          }
        }
      }
    }

    if ((++clock.ops & WALK_OPS_CHECK_MASK) === 0) {
      await yieldIfBudgetExceeded(clock);
    }
  }

  flush();
  return chunks.length === 1 ? chunks[0]! : chunks;
}

/**
 * Serialize a single JS value to UTF-8 JSON buffer chunks, yielding to the
 * event loop every `sliceBudgetMs` (~4ms) on large structures/strings.
 * Returns `null` when top-level `JSON.stringify(value)` returns `undefined`.
 */
export async function serializeJsonValueChunked(
  value: unknown,
  options?: { sliceBudgetMs?: number },
): Promise<SerializedJsonChunks | null> {
  const clock: SliceClock = {
    sliceStart: performance.now(),
    budgetMs: options?.sliceBudgetMs ?? DEFAULT_JSON_SLICE_BUDGET_MS,
    ops: 0,
  };
  return serializeSingleValueWithClock(value, '', false, clock);
}

/**
 * Serialize every element of a JSON array once into reusable UTF-8 buffer
 * chunks with time-sliced event-loop yielding across the entire array.
 */
export async function serializeJsonArrayElementsChunked(
  items: readonly unknown[],
  options?: { sliceBudgetMs?: number },
): Promise<SerializedJsonChunks[]> {
  const clock: SliceClock = {
    sliceStart: performance.now(),
    budgetMs: options?.sliceBudgetMs ?? DEFAULT_JSON_SLICE_BUDGET_MS,
    ops: 0,
  };
  const results = new Array<SerializedJsonChunks>(items.length);
  for (let index = 0; index < items.length; index += 1) {
    const encoded = await serializeSingleValueWithClock(
      items[index],
      String(index),
      true,
      clock,
    );
    results[index] = encoded ?? NULL_BUFFER;
  }
  return results;
}
