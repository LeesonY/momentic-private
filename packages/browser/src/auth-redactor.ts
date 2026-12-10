/**
 * High-speed single-pass authentication text redactor and iterative,
 * time-sliceable deep redaction / JSON size estimation for rrweb payloads.
 */

export interface AuthTextRedactor {
  readonly isEmpty: boolean;
  readonly minTokenLength: number;
  redact(text: string): string;
}

export const EMPTY_AUTH_TEXT_REDACTOR: AuthTextRedactor = Object.freeze({
  isEmpty: true,
  minTokenLength: Number.POSITIVE_INFINITY,
  redact(text: string): string {
    return text;
  },
});

const MAX_REGEX_SOURCE_LENGTH = 256 * 1024;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function safeEncodeURIComponent(value: string): string {
  try {
    return encodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Compiles a case-sensitive single-pass redactor for sensitive auth values:
 * - Empty strings are ignored.
 * - Raw values map to single `'•'`; distinct `encodeURIComponent(value)` forms
 *   map to `'%E2%80%A2'`.
 * - If a string is both a raw value and another value's URL-encoded form, the
 *   raw `'•'` replacement takes precedence.
 * - Tokens are sorted by descending length so longer overlapping tokens match
 *   before shorter prefixes.
 * - Empty token sets and strings shorter than `minTokenLength` return in O(1).
 */
export function compileAuthTextRedactor(
  values: readonly string[],
): AuthTextRedactor {
  if (!values.length) return EMPTY_AUTH_TEXT_REDACTOR;

  const replacements = new Map<string, string>();
  // Pass 1: raw values always take precedence ('•').
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (value) replacements.set(value, '•');
  }
  if (replacements.size === 0) return EMPTY_AUTH_TEXT_REDACTOR;

  // Pass 2: URL-encoded variants ('%E2%80%A2') when distinct and not already a raw value.
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (!value) continue;
    const encoded = safeEncodeURIComponent(value);
    if (encoded !== value && !replacements.has(encoded)) {
      replacements.set(encoded, '%E2%80%A2');
    }
  }

  const tokens = [...replacements.keys()].sort((a, b) => b.length - a.length);
  const minTokenLength = tokens[tokens.length - 1]!.length;

  if (tokens.length === 1) {
    const token = tokens[0]!;
    const replacement = replacements.get(token)!;
    return {
      isEmpty: false,
      minTokenLength,
      redact(text: string): string {
        if (text.length < minTokenLength || text.indexOf(token) === -1) {
          return text;
        }
        return text.replaceAll(token, replacement);
      },
    };
  }

  const lookup = (match: string): string => replacements.get(match) ?? '•';

  // Fast path: compile all tokens into a single alternation RegExp.
  const escaped = tokens.map(escapeRegExp);
  let totalSourceLen = 0;
  for (let i = 0; i < escaped.length; i += 1) {
    totalSourceLen += escaped[i]!.length + 1;
  }

  if (totalSourceLen <= MAX_REGEX_SOURCE_LENGTH) {
    try {
      const regex = new RegExp(escaped.join('|'), 'g');
      return {
        isEmpty: false,
        minTokenLength,
        redact(text: string): string {
          if (text.length < minTokenLength) return text;
          return text.replace(regex, lookup);
        },
      };
    } catch {
      // Fall through to chunked compilation on pathological regex input.
    }
  }

  // Fallback for extraordinarily large secret sets: chunk descending-length
  // tokens into multiple regexes.
  const regexChunks: RegExp[] = [];
  let chunkParts: string[] = [];
  let chunkLen = 0;
  for (let i = 0; i < escaped.length; i += 1) {
    const part = escaped[i]!;
    if (
      chunkParts.length > 0 &&
      chunkLen + part.length + 1 > MAX_REGEX_SOURCE_LENGTH
    ) {
      regexChunks.push(new RegExp(chunkParts.join('|'), 'g'));
      chunkParts = [];
      chunkLen = 0;
    }
    chunkParts.push(part);
    chunkLen += part.length + 1;
  }
  if (chunkParts.length > 0) {
    regexChunks.push(new RegExp(chunkParts.join('|'), 'g'));
  }

  return {
    isEmpty: false,
    minTokenLength,
    redact(text: string): string {
      if (text.length < minTokenLength) return text;
      let output = text;
      for (let i = 0; i < regexChunks.length; i += 1) {
        output = output.replace(regexChunks[i]!, lookup);
      }
      return output;
    },
  };
}

function setOwnProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

export function numberJsonLength(value: number): number {
  if (!Number.isFinite(value)) return 4; // 'null'
  if (Number.isInteger(value) && value >= 0) {
    if (value < 10) return 1;
    if (value < 100) return 2;
    if (value < 1000) return 3;
    if (value < 10_000) return 4;
    if (value < 100_000) return 5;
  }
  return String(value).length;
}

function primitiveJsonLength(value: unknown, inArray: boolean): number {
  const type = typeof value;
  if (type === 'string') return (value as string).length + 2;
  if (type === 'number') return numberJsonLength(value as number);
  if (type === 'boolean') return value ? 4 : 5;
  if (value === null) return 4;
  if (type === 'undefined' || type === 'function' || type === 'symbol') {
    return inArray ? 4 : 0;
  }
  return String(value).length;
}

function isOmittedObjectValue(value: unknown): boolean {
  const type = typeof value;
  return type === 'undefined' || type === 'function' || type === 'symbol';
}

export interface ValueProcessResult {
  readonly value: unknown;
  readonly changed: boolean;
  readonly bytes: number;
}

interface RedactArrayFrame {
  kind: 'array';
  source: unknown[];
  clone: unknown[] | null;
  index: number;
  bytes: number;
}

interface RedactObjectFrame {
  kind: 'object';
  source: Record<string, unknown>;
  keys: string[];
  clone: Record<string, unknown> | null;
  index: number;
  bytes: number;
  nonOmittedCount: number;
  pendingSafeKey: string;
  pendingKeyChanged: boolean;
}

type RedactFrame = RedactArrayFrame | RedactObjectFrame;

interface MeasureArrayFrame {
  kind: 'array';
  source: unknown[];
  index: number;
}

interface MeasureObjectFrame {
  kind: 'object';
  source: Record<string, unknown>;
  keys: string[];
  index: number;
  hasNonOmitted: boolean;
}

type MeasureFrame = MeasureArrayFrame | MeasureObjectFrame;

const CYCLE_CHECK_DEPTH = 64;

/**
 * Resumable iterative cursor that deeply redacts an arbitrary JSON-like value
 * (object keys and string values) and optionally computes its lightweight JSON
 * size estimate, preserving original object/array references whenever no key
 * or descendant changes.
 *
 * Designed to be stepped under a node budget or wall-clock time slice so even
 * 50,000-node rrweb FullSnapshots never block the Node.js event loop.
 */
export class IterativeValueCursor {
  private readonly redactor: AuthTextRedactor;
  private readonly measureBytes: boolean;
  private readonly measureOnly: boolean;
  private readonly redactStack: RedactFrame[] = [];
  private readonly measureStack: MeasureFrame[] = [];
  private measureRoot: unknown;
  private measureTotalBytes = 0;
  private result: ValueProcessResult | null = null;
  public lastStepCount = 0;

  constructor(
    root: unknown,
    redactor: AuthTextRedactor,
    measureBytes: boolean,
  ) {
    this.redactor = redactor;
    this.measureBytes = measureBytes;
    this.measureOnly = redactor.isEmpty && measureBytes;
    this.measureRoot = root;

    if (redactor.isEmpty && !measureBytes) {
      this.result = { value: root, changed: false, bytes: 0 };
      return;
    }

    if (typeof root === 'string') {
      const safe = redactor.isEmpty ? root : redactor.redact(root);
      this.result = {
        value: safe,
        changed: safe !== root,
        bytes: measureBytes ? safe.length + 2 : 0,
      };
      return;
    }

    if (!root || typeof root !== 'object') {
      this.result = {
        value: root,
        changed: false,
        bytes: measureBytes ? primitiveJsonLength(root, true) : 0,
      };
      return;
    }

    if (this.measureOnly) {
      this.pushMeasureContainer(root);
    } else {
      this.pushRedactContainer(root);
    }
  }

  public get done(): boolean {
    return this.result !== null;
  }

  public getResult(): ValueProcessResult {
    if (!this.result) {
      throw new Error('IterativeValueCursor has not completed yet');
    }
    return this.result;
  }

  /**
   * Advances up to `maxSteps` nodes, optionally stopping early once `deadline`
   * (`performance.now()` ms) is reached. Returns `true` when completed.
   */
  public step(
    maxSteps: number,
    deadline?: number,
    checkInterval = 256,
  ): boolean {
    this.lastStepCount = 0;
    if (this.result !== null) return true;
    if (this.measureOnly) {
      return this.stepMeasureOnly(maxSteps, deadline, checkInterval);
    }
    return this.stepRedact(maxSteps, deadline, checkInterval);
  }

  public runToCompletion(): ValueProcessResult {
    while (this.result === null) {
      this.step(Number.MAX_SAFE_INTEGER);
    }
    return this.result;
  }

  private pushMeasureContainer(container: object): void {
    if (Array.isArray(container)) {
      const len = container.length;
      this.measureTotalBytes += len > 1 ? len + 1 : 2;
      this.measureStack.push({
        kind: 'array',
        source: container,
        index: 0,
      });
      return;
    }
    this.measureTotalBytes += 2;
    this.measureStack.push({
      kind: 'object',
      source: container as Record<string, unknown>,
      keys: Object.keys(container),
      index: 0,
      hasNonOmitted: false,
    });
  }

  private hasMeasureCycle(candidate: object): boolean {
    const stack = this.measureStack;
    if (stack.length <= CYCLE_CHECK_DEPTH) return false;
    for (let i = 0; i < stack.length; i += 1) {
      if (stack[i]!.source === candidate) return true;
    }
    return false;
  }

  private stepMeasureOnly(
    maxSteps: number,
    deadline?: number,
    checkInterval = 256,
  ): boolean {
    const stack = this.measureStack;
    let steps = 0;

    while (stack.length > 0) {
      if (steps >= maxSteps) {
        this.lastStepCount = steps;
        return false;
      }
      if (
        deadline !== undefined &&
        steps > 0 &&
        steps % checkInterval === 0 &&
        performance.now() >= deadline
      ) {
        this.lastStepCount = steps;
        return false;
      }
      steps += 1;

      const frame = stack[stack.length - 1]!;
      if (frame.kind === 'array') {
        if (frame.index >= frame.source.length) {
          stack.pop();
          continue;
        }
        const item = frame.source[frame.index];
        frame.index += 1;
        if (item && typeof item === 'object') {
          if (!this.hasMeasureCycle(item)) {
            this.pushMeasureContainer(item);
          } else {
            this.measureTotalBytes += 4;
          }
        } else {
          this.measureTotalBytes += primitiveJsonLength(item, true);
        }
        continue;
      }

      if (frame.index >= frame.keys.length) {
        stack.pop();
        continue;
      }
      const key = frame.keys[frame.index]!;
      frame.index += 1;
      const item = frame.source[key];
      if (isOmittedObjectValue(item)) continue;
      if (frame.hasNonOmitted) this.measureTotalBytes += 1;
      else frame.hasNonOmitted = true;
      this.measureTotalBytes += key.length + 3;
      if (item && typeof item === 'object') {
        if (!this.hasMeasureCycle(item)) {
          this.pushMeasureContainer(item);
        } else {
          this.measureTotalBytes += 4;
        }
      } else {
        this.measureTotalBytes += primitiveJsonLength(item, false);
      }
    }

    this.lastStepCount = steps;
    this.result = {
      value: this.measureRoot,
      changed: false,
      bytes: this.measureTotalBytes,
    };
    return true;
  }

  private pushRedactContainer(container: object): void {
    if (Array.isArray(container)) {
      const len = container.length;
      this.redactStack.push({
        kind: 'array',
        source: container,
        clone: null,
        index: 0,
        bytes: this.measureBytes ? (len > 1 ? len + 1 : 2) : 0,
      });
      return;
    }
    this.redactStack.push({
      kind: 'object',
      source: container as Record<string, unknown>,
      keys: Object.keys(container),
      clone: null,
      index: 0,
      bytes: this.measureBytes ? 2 : 0,
      nonOmittedCount: 0,
      pendingSafeKey: '',
      pendingKeyChanged: false,
    });
  }

  private hasRedactCycle(candidate: object): boolean {
    const stack = this.redactStack;
    if (stack.length <= CYCLE_CHECK_DEPTH) return false;
    for (let i = 0; i < stack.length; i += 1) {
      if (stack[i]!.source === candidate) return true;
    }
    return false;
  }

  private materializeObjectClone(
    frame: RedactObjectFrame,
  ): Record<string, unknown> {
    if (frame.clone !== null) return frame.clone;
    const clone: Record<string, unknown> = {};
    for (let i = 0; i < frame.index; i += 1) {
      const prevKey = frame.keys[i]!;
      setOwnProperty(clone, prevKey, frame.source[prevKey]);
    }
    frame.clone = clone;
    return clone;
  }

  private deliverChildResult(
    childValue: unknown,
    childChanged: boolean,
    childBytes: number,
  ): void {
    const stack = this.redactStack;
    if (stack.length === 0) {
      this.result = {
        value: childValue,
        changed: childChanged,
        bytes: childBytes,
      };
      return;
    }

    const parent = stack[stack.length - 1]!;
    if (this.measureBytes) parent.bytes += childBytes;
    if (parent.kind === 'array') {
      if (childChanged) {
        if (parent.clone === null) parent.clone = parent.source.slice();
        parent.clone[parent.index] = childValue;
      }
      parent.index += 1;
      return;
    }

    if (parent.pendingKeyChanged || childChanged) {
      const clone = this.materializeObjectClone(parent);
      setOwnProperty(clone, parent.pendingSafeKey, childValue);
    } else if (parent.clone !== null) {
      setOwnProperty(parent.clone, parent.pendingSafeKey, childValue);
    }
    parent.index += 1;
  }

  private stepRedact(
    maxSteps: number,
    deadline?: number,
    checkInterval = 256,
  ): boolean {
    const stack = this.redactStack;
    const redactor = this.redactor;
    const measureBytes = this.measureBytes;
    let steps = 0;

    while (stack.length > 0) {
      if (steps >= maxSteps) {
        this.lastStepCount = steps;
        return false;
      }
      if (
        deadline !== undefined &&
        steps > 0 &&
        steps % checkInterval === 0 &&
        performance.now() >= deadline
      ) {
        this.lastStepCount = steps;
        return false;
      }
      steps += 1;

      const frame = stack[stack.length - 1]!;
      if (frame.kind === 'array') {
        if (frame.index >= frame.source.length) {
          stack.pop();
          this.deliverChildResult(
            frame.clone ?? frame.source,
            frame.clone !== null,
            frame.bytes,
          );
          continue;
        }
        const item = frame.source[frame.index];
        if (typeof item === 'string') {
          const safe = redactor.redact(item);
          if (measureBytes) frame.bytes += safe.length + 2;
          if (safe !== item) {
            if (frame.clone === null) frame.clone = frame.source.slice();
            frame.clone[frame.index] = safe;
          }
          frame.index += 1;
          continue;
        }
        if (item && typeof item === 'object') {
          if (!this.hasRedactCycle(item)) {
            this.pushRedactContainer(item);
          } else {
            if (measureBytes) frame.bytes += 4;
            frame.index += 1;
          }
          continue;
        }
        if (measureBytes) frame.bytes += primitiveJsonLength(item, true);
        frame.index += 1;
        continue;
      }

      if (frame.index >= frame.keys.length) {
        stack.pop();
        this.deliverChildResult(
          frame.clone ?? frame.source,
          frame.clone !== null,
          frame.bytes,
        );
        continue;
      }

      const key = frame.keys[frame.index]!;
      const item = frame.source[key];
      const safeKey = redactor.redact(key);
      const keyChanged = safeKey !== key;

      if (measureBytes && !isOmittedObjectValue(item)) {
        if (frame.nonOmittedCount > 0) frame.bytes += 1;
        frame.nonOmittedCount += 1;
        frame.bytes += safeKey.length + 3;
      }

      if (typeof item === 'string') {
        const safeValue = redactor.redact(item);
        if (measureBytes) frame.bytes += safeValue.length + 2;
        if (keyChanged || safeValue !== item) {
          const clone = this.materializeObjectClone(frame);
          setOwnProperty(clone, safeKey, safeValue);
        } else if (frame.clone !== null) {
          setOwnProperty(frame.clone, safeKey, safeValue);
        }
        frame.index += 1;
        continue;
      }

      if (item && typeof item === 'object') {
        if (!this.hasRedactCycle(item)) {
          frame.pendingSafeKey = safeKey;
          frame.pendingKeyChanged = keyChanged;
          this.pushRedactContainer(item);
        } else {
          if (measureBytes) frame.bytes += 4;
          if (keyChanged) {
            const clone = this.materializeObjectClone(frame);
            setOwnProperty(clone, safeKey, item);
          } else if (frame.clone !== null) {
            setOwnProperty(frame.clone, safeKey, item);
          }
          frame.index += 1;
        }
        continue;
      }

      if (measureBytes && !isOmittedObjectValue(item)) {
        frame.bytes += primitiveJsonLength(item, false);
      }
      if (keyChanged) {
        const clone = this.materializeObjectClone(frame);
        setOwnProperty(clone, safeKey, item);
      } else if (frame.clone !== null) {
        setOwnProperty(frame.clone, safeKey, item);
      }
      frame.index += 1;
    }

    this.lastStepCount = steps;
    return this.result !== null;
  }
}

/**
 * Synchronously redacts all object keys and string values using the iterative
 * zero-unnecessary-clone engine. O(1) fast-path when `redactor.isEmpty`.
 */
export function redactValueSync(
  value: unknown,
  redactor: AuthTextRedactor,
): unknown {
  if (redactor.isEmpty) return value;
  if (typeof value === 'string') return redactor.redact(value);
  if (!value || typeof value !== 'object') return value;
  return new IterativeValueCursor(value, redactor, false).runToCompletion()
    .value;
}
