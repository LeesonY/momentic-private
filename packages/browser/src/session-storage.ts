import { randomUUID } from 'node:crypto';
import type { BrowserContext, Frame, Page } from 'playwright';
import { AuthStateError, AUTH_STATE_LIMITS } from './auth-state.js';
import type { ApprovedAuthState } from './types.js';

const SESSION_STORAGE_READ_TIMEOUT_MS = 2000;
const SESSION_RESTORE_MARKER_PREFIX = '__localqa_session_restore_v1_';
const markerKeysByContext = new WeakMap<object, Set<string>>();
const monitorStateByContext = new WeakMap<
  object,
  {
    bindingName: string;
    documentKey: string;
    versionKey: string;
    pendingKey: string;
  }
>();

type SessionStorageMonitorKeys = {
  bindingName: string | null;
  documentKey: string | null;
  versionKey: string | null;
  pendingKey: string | null;
};

function markerKeys(context: object): Set<string> {
  let keys = markerKeysByContext.get(context);
  if (!keys) {
    keys = new Set();
    markerKeysByContext.set(context, keys);
  }
  return keys;
}

/**
 * Install one-time, origin-pinned sessionStorage restoration before the next
 * document in each tab runs application scripts. sessionStorage is per
 * top-level browsing context, so a newly opened tab restores once unless the
 * browser copied its opener's already-restored sessionStorage (window.open).
 */
export async function installApprovedSessionStorage(
  context: BrowserContext,
  state: ApprovedAuthState,
): Promise<void> {
  const entries = (state.origins ?? []).filter(
    (entry) => (entry.sessionStorage?.length ?? 0) > 0,
  );
  if (!entries.length) return;

  const keys = markerKeys(context);
  const plans = entries.map((entry) => {
    const markerKey = `${SESSION_RESTORE_MARKER_PREFIX}${randomUUID()}`;
    keys.add(markerKey);
    return {
      origin: entry.origin,
      sessionStorage: entry.sessionStorage!,
      markerKey,
    };
  });

  try {
    await context.addInitScript((restorePlans) => {
      const plan = restorePlans.find((item) => item.origin === location.origin);
      if (!plan) return;

      let storage: Storage;
      try {
        storage = window.sessionStorage;
      } catch {
        throw new Error('AUTH_STATE_RESTORE_FAILED');
      }
      const preserveMarker = () => {
        try {
          if (storage.getItem(plan.markerKey) !== '1')
            storage.setItem(plan.markerKey, '1');
        } catch {
          // Never include storage values or browser diagnostics in an error.
        }
      };
      // Register on every document, including documents whose tab was already
      // restored. If an app clears sessionStorage on logout before a full
      // navigation, preserve the one-time bit so the next document does not
      // silently log the user back in.
      window.addEventListener('pagehide', preserveMarker);
      try {
        if (storage.getItem(plan.markerKey) === '1') return;
        for (const item of plan.sessionStorage)
          storage.setItem(item.name, item.value);
        storage.setItem(plan.markerKey, '1');
      } catch {
        throw new Error('AUTH_STATE_RESTORE_FAILED');
      }
    }, plans);
  } catch {
    throw new AuthStateError('BROWSER_UNAVAILABLE');
  }
}

/** Internal per-context keys are omitted from later approved-state exports. */
export function approvedSessionStorageMarkerKeys(
  context: object,
): ReadonlySet<string> {
  return markerKeysByContext.get(context) ?? new Set<string>();
}

export function sessionStorageMonitorKeys(
  context: object,
): SessionStorageMonitorKeys {
  const state = monitorStateByContext.get(context);
  return {
    bindingName: state?.bindingName ?? null,
    documentKey: state?.documentKey ?? null,
    versionKey: state?.versionKey ?? null,
    pendingKey: state?.pendingKey ?? null,
  };
}

/**
 * Install an early observer. The host decides whether a key is authentication
 * material; runtime monitoring intentionally has no export-size limits.
 */
export async function installSessionStorageMonitor(
  context: BrowserContext,
  onChange: (origin: string, name: string, value: string) => boolean,
): Promise<void> {
  const bindingName = `__localqa_session_storage_watch_${randomUUID().replaceAll('-', '')}`;
  const documentKey = `__localqa_session_storage_document_${randomUUID().replaceAll('-', '')}`;
  const versionKey = `__localqa_session_storage_version_${randomUUID().replaceAll('-', '')}`;
  const pendingKey = `__localqa_session_storage_pending_${randomUUID().replaceAll('-', '')}`;

  await context.exposeBinding(bindingName, (source, payload: unknown) => {
    let origin: string;
    try {
      origin = new URL(source.frame.url()).origin;
    } catch {
      return false;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
      return false;
    const notification = payload as {
      name?: unknown;
      value?: unknown;
      barrier?: unknown;
    };
    if (notification.barrier === true) return true;
    if (
      typeof notification.name !== 'string' ||
      typeof notification.value !== 'string'
    )
      return false;
    try {
      return onChange(origin, notification.name, notification.value);
    } catch {
      return false;
    }
  });

  await context.addInitScript(
    ({
      bindingName: notifyName,
      documentKey: documentName,
      versionKey: versionName,
      pendingKey: pendingName,
    }) => {
      let storage: Storage;
      try {
        storage = window.sessionStorage;
      } catch {
        // Opaque-origin documents have no sessionStorage and nothing to watch.
        return;
      }
      const pending = new Set<Promise<unknown>>();
      const target = window as unknown as Record<string, unknown>;
      target[documentName] =
        `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      target[versionName] = 0;
      target[pendingName] = pending;

      const binding = target[notifyName] as
        ((payload: unknown) => Promise<unknown>) | undefined;
      const notify = (name?: string, value?: string) => {
        target[versionName] = Number(target[versionName] ?? 0) + 1;
        if (name === undefined || value === undefined || !binding) return;
        const task = binding({ name, value });
        pending.add(task);
        void task.finally(() => pending.delete(task)).catch(() => {});
      };
      const flushPending = async () => {
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const versionBefore = Number(target[versionName] ?? 0);
          await Promise.all([...pending]);
          if (typeof binding === 'function') {
            const accepted = await binding({ barrier: true });
            if (accepted !== true)
              throw new Error('SESSION_STORAGE_SYNC_FAILED');
          }
          if (versionBefore === Number(target[versionName] ?? 0)) return;
        }
        throw new Error('SESSION_STORAGE_SYNC_FAILED');
      };

      const originalSetItem = Storage.prototype.setItem;
      const originalRemoveItem = Storage.prototype.removeItem;
      const originalClear = Storage.prototype.clear;
      window.addEventListener('pagehide', () => {
        if (pending.size > 0) void flushPending().catch(() => {});
      });
      Storage.prototype.setItem = function (name: string, value: string) {
        const result = Reflect.apply(originalSetItem, this, [name, value]);
        if (this === storage) notify(String(name), String(value));
        return result;
      };
      Storage.prototype.removeItem = function (name: string) {
        const result = Reflect.apply(originalRemoveItem, this, [name]);
        if (this === storage) notify();
        return result;
      };
      Storage.prototype.clear = function () {
        const result = Reflect.apply(originalClear, this, []);
        if (this === storage) notify();
        return result;
      };
      const proxy = new Proxy(storage, {
        get(targetStorage, property) {
          const value = Reflect.get(targetStorage, property, targetStorage);
          return typeof value === 'function' &&
            ['key', 'getItem', 'setItem', 'removeItem', 'clear'].includes(
              String(property),
            )
            ? value.bind(targetStorage)
            : value;
        },
        set(targetStorage, property, value) {
          const result = Reflect.set(
            targetStorage,
            property,
            value,
            targetStorage,
          );
          if (result) notify(String(property), String(value));
          return result;
        },
        deleteProperty(targetStorage, property) {
          const result = Reflect.deleteProperty(targetStorage, property);
          if (result) notify();
          return result;
        },
      });
      try {
        Object.defineProperty(window, 'sessionStorage', {
          configurable: false,
          enumerable: true,
          get: () => proxy,
        });
      } catch {
        // Storage.prototype hooks still cover setItem/removeItem/clear.
      }
      for (let index = 0; index < storage.length; index += 1) {
        const name = storage.key(index);
        if (name === null || name.startsWith('__localqa_session_restore_v1_'))
          continue;
        const value = storage.getItem(name);
        if (value !== null) notify(name, value);
      }
    },
    { bindingName, documentKey, versionKey, pendingKey },
  );

  monitorStateByContext.set(context, {
    bindingName,
    documentKey,
    versionKey,
    pendingKey,
  });
}

/** Wait for tracked storage writes in one document without changing session state. */
export async function synchronizeSessionStoragePage(
  target: Page | Frame,
  monitorKeys: SessionStorageMonitorKeys,
): Promise<void> {
  if (!monitorKeys.bindingName || !monitorKeys.pendingKey) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      target.evaluate(async (input) => {
        try {
          void window.sessionStorage;
        } catch {
          // Opaque origins cannot hold values, so there is nothing to flush.
          return;
        }
        if (!input.bindingName || !input.pendingKey) return;
        const targetWindow = window as unknown as Record<string, unknown>;
        const binding = targetWindow[input.bindingName];
        if (typeof binding !== 'function') return;
        const pending = targetWindow[input.pendingKey];
        if (pending instanceof Set)
          await Promise.all([...pending] as Promise<unknown>[]);
        const accepted = await (
          binding as (payload: unknown) => Promise<unknown>
        )({ barrier: true });
        if (accepted !== true) throw new Error('SESSION_STORAGE_SYNC_FAILED');
      }, monitorKeys),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('SESSION_STORAGE_SYNC_TIMEOUT')),
          SESSION_STORAGE_READ_TIMEOUT_MS,
        );
      }),
    ]);
  } catch {
    throw new AuthStateError('BROWSER_UNAVAILABLE');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Read storage for export, optionally restricted to already-tracked auth keys. */
export async function captureSessionStorageFromPage(
  page: Page | Frame,
  markers: ReadonlySet<string> = new Set<string>(),
  monitorKeys: SessionStorageMonitorKeys = {
    bindingName: null,
    documentKey: null,
    versionKey: null,
    pendingKey: null,
  },
  trackedKeys: readonly string[] | null = null,
  enforceExportLimits = true,
): Promise<Array<{ name: string; value: string }>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await synchronizeSessionStoragePage(page, monitorKeys);
    const items = await Promise.race([
      page.evaluate(
        (input) => {
          let storage: Storage;
          try {
            storage = window.sessionStorage;
          } catch {
            // An opaque origin cannot hold sessionStorage values.
            return [];
          }
          const allowed =
            input.trackedKeys === null ? null : new Set(input.trackedKeys);
          const result: Array<{ name: string; value: string }> = [];
          for (let index = 0; index < storage.length; index += 1) {
            const name = storage.key(index);
            if (
              name === null ||
              name.startsWith(input.markerPrefix) ||
              input.markerKeys.includes(name) ||
              (allowed !== null && !allowed.has(name))
            )
              continue;
            const value = storage.getItem(name);
            if (value !== null) result.push({ name, value });
          }
          result.sort((left, right) => left.name.localeCompare(right.name));
          if (input.enforceExportLimits) {
            const utf8 = new TextEncoder();
            if (result.length > input.limits.sessionStorageKeysPerOrigin)
              throw new Error('AUTH_STATE_LIMIT_EXCEEDED');
            for (const item of result) {
              if (
                utf8.encode(item.name).byteLength >
                  input.limits.maxValueUtf8Bytes ||
                utf8.encode(item.value).byteLength >
                  input.limits.maxValueUtf8Bytes
              )
                throw new Error('AUTH_STATE_LIMIT_EXCEEDED');
            }
            if (
              utf8.encode(JSON.stringify(result)).byteLength >
              input.limits.maxSerializedUtf8Bytes
            )
              throw new Error('AUTH_STATE_LIMIT_EXCEEDED');
          }
          return result;
        },
        {
          markerKeys: [...markers],
          markerPrefix: SESSION_RESTORE_MARKER_PREFIX,
          limits: AUTH_STATE_LIMITS,
          trackedKeys,
          enforceExportLimits,
        },
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('AUTH_STATE_CAPTURE_TIMEOUT')),
          SESSION_STORAGE_READ_TIMEOUT_MS,
        );
      }),
    ]);
    if (!Array.isArray(items)) throw new AuthStateError('BROWSER_UNAVAILABLE');
    return items;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('AUTH_STATE_LIMIT_EXCEEDED')
    )
      throw new AuthStateError('VALIDATION_ERROR');
    throw new AuthStateError('BROWSER_UNAVAILABLE');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function captureSessionStorageDocumentId(
  target: Page | Frame,
  documentKey: string | null,
): Promise<string | null> {
  if (!documentKey) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const documentId = await Promise.race([
      target.evaluate((key) => {
        const value = (window as unknown as Record<string, unknown>)[key];
        return typeof value === 'string' ? value : null;
      }, documentKey),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('AUTH_STATE_CAPTURE_TIMEOUT')),
          SESSION_STORAGE_READ_TIMEOUT_MS,
        );
      }),
    ]);
    // A document not reached by the init script (such as an opaque origin) has
    // no id. Null is valid and must not poison the owning browser session.
    return typeof documentId === 'string' ? documentId : null;
  } catch {
    throw new AuthStateError('BROWSER_UNAVAILABLE');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function pageOrigin(page: Page | Frame): string | null {
  try {
    const url = new URL(page.url());
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

/** Read only already-open pages at approved origins; never navigate to collect. */
export async function captureApprovedSessionStorage(
  context: BrowserContext,
  approvedOrigins: ReadonlySet<string>,
  trackedKeysForOrigin?: (origin: string) => readonly string[],
): Promise<
  Array<{ origin: string; sessionStorage: { name: string; value: string }[] }>
> {
  const byOrigin = new Map<string, Array<{ name: string; value: string }>>();
  for (const page of context.pages()) {
    const targets = typeof page.frames === 'function' ? page.frames() : [page];
    for (const target of targets) {
      const origin = pageOrigin(target);
      if (!origin || !approvedOrigins.has(origin)) continue;
      const trackedKeys = trackedKeysForOrigin?.(origin) ?? null;
      if (trackedKeys !== null && trackedKeys.length === 0) continue;
      const items = await captureSessionStorageFromPage(
        target,
        approvedSessionStorageMarkerKeys(context),
        sessionStorageMonitorKeys(context),
        trackedKeys,
        true,
      );
      const previous = byOrigin.get(origin);
      if (previous && JSON.stringify(previous) !== JSON.stringify(items))
        throw new AuthStateError('VALIDATION_ERROR');
      byOrigin.set(origin, items);
    }
  }
  return [...byOrigin]
    .filter(([, items]) => items.length > 0)
    .map(([origin, sessionStorage]) => ({ origin, sessionStorage }));
}
