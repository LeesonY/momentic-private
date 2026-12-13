import {
  chromium,
  type Browser,
  type BrowserContext,
  type ElementHandle,
  type Frame,
  type Page,
  type Request,
} from 'playwright';
import { randomUUID } from 'node:crypto';
import type {
  ToolCall,
  Locator,
  NodeTarget,
  ToolResult,
  BrowserSnapshot,
  Artifact,
} from '@localqa/contracts';
import type {
  BrowserExecuteToolOptions,
  BrowserPort,
  BrowserSession,
} from './port.js';
import {
  STABLE_REASON_CODES,
  type BrowserSessionOptions,
  type SessionRecording,
} from './types.js';
import { chromiumLaunchOptions } from './chromium-launch.js';
import { getRrwebScript } from './rrweb-script.js';
import { PolicyInterceptor } from './policy.js';
import {
  SessionRecorder,
  isValidUuid,
  type ActionAuditEntry,
} from './recorder.js';
import {
  compileAuthTextRedactor,
  IterativeValueCursor,
  numberJsonLength,
  redactValueSync,
  type AuthTextRedactor,
} from './auth-redactor.js';
import { ReplayAssetCollector } from './replay-assets.js';
import { WaitAndRecoveryManager } from './waiter.js';
import { watchWriteEvidence } from './write-evidence.js';
import {
  collectActionReadFailures,
  ToolExecutor,
  getPressNoEffectHint,
  isPreDispatchVersionConflict,
  markPreDispatchVersionConflict,
  markPressNoEffectHint,
  normalizePollingSignature,
} from './executor.js';
import {
  buildOriginSummarySnapshot,
  captureBrowserSnapshot,
  clearTrackedMainDocumentStatus,
  resolveFallbackMainDocumentStatus,
  scrubSnapshotNodeCaptions,
  trackContextMainDocumentResponses,
  trackPageMainDocumentResponses,
} from './snapshot.js';
import { PageTabManager, isPageClosed, safePageUrl } from './page-tabs.js';
import { sanitizeText, sanitizeUrl } from './redaction.js';
import { AuthStateError, validateApprovedAuthState } from './auth-state.js';
import {
  approvedSessionStorageMarkerKeys,
  captureSessionStorageFromPage,
  installApprovedSessionStorage,
  installSessionStorageMonitor,
  sessionStorageMonitorKeys,
} from './session-storage.js';
import {
  resolveRegressionLocator,
  resolveCachedRegressionLocator,
} from './regression-locator.js';

const RRWEB_RECORDER_SCRIPT = `
(() => {
  // Only the top document records. This keeps cross-origin (and same-origin)
  // iframe contents out of the replay instead of starting a second recorder.
  if (window.top !== window) return;
  let buffer = [];
  let recordedDoc = null;
  const flush = () => {
    if (!buffer.length) return;
    const batch = buffer;
    buffer = [];
    try { return window.__localqa_rrweb_emit(batch); } catch {}
  };
  window.__localqa_rrweb_stop = null;
  window.__localqa_rrweb_flush = flush;
  window.addEventListener('pagehide', flush);
  window.addEventListener('beforeunload', flush);
  setInterval(flush, 1000);
  const start = () => {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    if (window.__localqa_rrweb_stop && recordedDoc === document) return;
    if (!window.rrweb || typeof window.rrweb.record !== 'function') return;
    if (typeof window.__localqa_rrweb_stop === 'function') {
      try { window.__localqa_rrweb_stop(); } catch {}
      window.__localqa_rrweb_stop = null;
    }
    try {
      recordedDoc = document;
      window.__localqa_rrweb_stop = window.rrweb.record({
        emit(event) {
          if (event && event.type === 4 && event.data && typeof event.data.href === 'string') {
            try {
              const parsed = new URL(event.data.href);
              if (parsed.protocol === 'http:' || parsed.protocol === 'https:')
                event.data.href = parsed.origin + parsed.pathname;
            } catch {}
          }
          buffer.push(event);
        },
        maskAllInputs: true,
        recordCanvas: false,
        blockSelector: 'input[type="hidden"]',
        maskInputFn: () => '***',
        inlineStylesheet: true,
        collectFonts: false,
        recordCrossOriginIframes: false,
      });
    } catch {
      recordedDoc = null;
      window.__localqa_rrweb_stop = null;
    }
  };
  if (document.readyState === 'complete') setTimeout(start, 0);
  window.addEventListener('load', () => setTimeout(start, 0));
})();
`;

interface OriginTelemetryFilter {
  isPageAllowed: (page: Page) => boolean;
  isUrlAllowed: (url: string) => boolean;
}

function createOriginTelemetryFilter(
  allowedOrigins?: readonly string[] | undefined,
): OriginTelemetryFilter | undefined {
  if (!allowedOrigins || allowedOrigins.length === 0) return undefined;
  const allowedSet = new Set<string>();
  for (const entry of allowedOrigins) {
    try {
      const parsed = new URL(entry);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        allowedSet.add(parsed.origin.toLowerCase());
      }
    } catch {
      // Ignore malformed origin entries; non-empty allowedOrigins still fails closed.
    }
  }
  const isUrlAllowed = (url: string): boolean => {
    if (!url) return false;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
      }
      return allowedSet.has(parsed.origin.toLowerCase());
    } catch {
      return false;
    }
  };
  const isPageAllowed = (page: Page): boolean => {
    if (!page || isPageClosed(page)) return false;
    return isUrlAllowed(safePageUrl(page));
  };
  return { isPageAllowed, isUrlAllowed };
}

function createSessionRecorder(
  options: BrowserSessionOptions,
): SessionRecorder {
  const filter = createOriginTelemetryFilter(options.allowedOrigins);
  return new SessionRecorder({
    projectId: options.projectId,
    runId: options.runId,
    taskId: options.taskId,
    artifactsDir: options.artifactsDir,
    ...(filter ?? {}),
  });
}

export const SCREENSHOT_FRAME_TIMEOUT_MS = 2000;
export const SCREENSHOT_CAPTURE_TIMEOUT_MS = 10_000;
export const SCREENSHOT_MASK_TTL_MS = 15_000;
export const SCREENSHOT_MASK_MAX_NODES = 50_000;
export const SCREENSHOT_MASK_MAX_MUTATION_NODES = 20_000;
// A rotated-away login value can still be valid server-side, so it stays a
// redaction value. Bounded so a rapidly rotating key cannot grow without end.
const SESSION_STORAGE_VALUE_HISTORY = 16;
const RRWEB_SLICE_BUDGET_MS = 4;
const RRWEB_SYNC_INLINE_NODE_BUDGET = 64;
const RRWEB_MIN_EVENT_BYTES = 16;
const RRWEB_MAX_PENDING_BATCHES = 512;
const RRWEB_MAX_PENDING_EVENTS = 50_000;
const MAX_IDLE_POLLING_SIGNATURES = 200;
const MAX_IDLE_POLLING_PAGES = 20;
const IDLE_POLLING_REPEAT_WINDOW_MS = 60_000;
const MAX_IDLE_POLLING_SIGNATURE_LENGTH = 512;

interface PendingRrwebBatch {
  items: unknown[];
  index: number;
  extraValues: Set<string> | null;
  compiledRedactor: AuthTextRedactor | null;
  compiledAuthRevision: number;
}

interface ActiveRrwebIntake {
  cursor: IterativeValueCursor;
  missedValues: Set<string>;
}

interface ActiveRrwebRescan {
  redactor: AuthTextRedactor;
  index: number;
  targetCount: number;
  cursor: IterativeValueCursor | null;
}

async function withBoundedTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('BROWSER_UNAVAILABLE')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function maskScreenshotFrame(input: {
  values: string[];
  key: string;
  ttlMs: number;
  maxNodes?: number;
  maxMutationNodes?: number;
}): void {
  const targetWindow = window as unknown as Record<string, unknown>;
  const pageWindow = window;
  const pageDocument = document;
  const winGlobals = pageWindow as unknown as Record<string, unknown>;
  const MutationObserverCtor = (winGlobals.MutationObserver ??
    globalThis.MutationObserver) as typeof MutationObserver | undefined;
  const customElementsRegistry = (winGlobals.customElements ??
    globalThis.customElements) as CustomElementRegistry | undefined;

  const maxNodes =
    typeof input.maxNodes === 'number' && input.maxNodes >= 0
      ? input.maxNodes
      : 50_000;
  const maxMutationNodes =
    typeof input.maxMutationNodes === 'number' && input.maxMutationNodes >= 0
      ? input.maxMutationNodes
      : 20_000;

  // Pre-compile deduplicated secret patterns (longest first so a shorter
  // overlapping token cannot leave part of a longer token unmasked).
  const patternMap = new Map<string, string>();
  for (const secret of input.values) {
    if (!secret) continue;
    if (!patternMap.has(secret)) {
      patternMap.set(secret, '•'.repeat(secret.length));
    }
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && !patternMap.has(encoded)) {
      patternMap.set(encoded, '•'.repeat(encoded.length));
    }
  }
  const patterns = [...patternMap.entries()]
    .sort((a, b) => b[0].length - a[0].length)
    .map(([pattern, replacement]) => ({ pattern, replacement }));

  if (patterns.length === 0) {
    targetWindow[input.key] = () => {
      delete targetWindow[input.key];
    };
    return;
  }

  const saved = new Map<
    object,
    Map<
      string,
      { original: string; masked: string; write(value: string): void }
    >
  >();
  const savedMedia = new Map<
    HTMLElement,
    { visibility: string; hasOpacity: boolean; opacity: string | undefined }
  >();
  const patchedDescriptors: Array<{
    proto: object;
    descriptor: PropertyDescriptor;
  }> = [];
  let active = true;
  let internalWrite = false;
  const observers: MutationObserver[] = [];
  const observedRoots = new WeakSet<object>();
  const maskedAttributes = ['placeholder', 'title', 'alt'] as const;

  const redact = (value: string): string => {
    if (!value) return value;
    let output = value;
    for (let i = 0; i < patterns.length; i += 1) {
      const entry = patterns[i]!;
      if (output.indexOf(entry.pattern) !== -1) {
        output = output.split(entry.pattern).join(entry.replacement);
      }
    }
    return output;
  };

  const protect = (
    owner: object,
    slot: string,
    read: () => string | null,
    write: (value: string) => void,
  ): void => {
    const current = read();
    let fields = saved.get(owner);
    let state = fields?.get(slot);
    if (current === null || current === '') {
      if (state && fields) {
        fields.delete(slot);
        if (fields.size === 0) saved.delete(owner);
      }
      return;
    }
    if (state) {
      if (current === state.masked) return;
      state.original = current;
      const nextMasked = redact(current);
      if (nextMasked === current) {
        fields?.delete(slot);
        if (fields && fields.size === 0) saved.delete(owner);
        return;
      }
      state.masked = nextMasked;
      internalWrite = true;
      try {
        write(nextMasked);
      } finally {
        internalWrite = false;
      }
      return;
    }
    const masked = redact(current);
    if (masked === current) return;
    if (!fields) {
      fields = new Map();
      saved.set(owner, fields);
    }
    state = { original: current, masked, write };
    fields.set(slot, state);
    internalWrite = true;
    try {
      write(masked);
    } finally {
      internalWrite = false;
    }
  };

  const hideElement = (
    element: HTMLElement | null | undefined,
    failClosedOpacity = false,
  ): boolean => {
    if (!element || typeof element !== 'object' || !element.style) return false;
    const currentVisibility = element.style.visibility;
    const existing = savedMedia.get(element);
    if (!existing) {
      savedMedia.set(element, {
        visibility: currentVisibility,
        hasOpacity: failClosedOpacity,
        opacity: failClosedOpacity ? element.style.opacity : undefined,
      });
    } else {
      if (currentVisibility !== 'hidden') {
        existing.visibility = currentVisibility;
      }
      if (failClosedOpacity && !existing.hasOpacity) {
        existing.hasOpacity = true;
        existing.opacity = element.style.opacity;
      }
    }
    if (currentVisibility !== 'hidden') {
      element.style.visibility = 'hidden';
    }
    if (failClosedOpacity && element.style.opacity !== '0') {
      element.style.opacity = '0';
    }
    return true;
  };

  const resolveContainerElement = (node: unknown): HTMLElement | null => {
    let cursor = node as {
      nodeType?: number;
      style?: CSSStyleDeclaration;
      parentElement?: HTMLElement | null;
      parentNode?: unknown;
      host?: HTMLElement | null;
      documentElement?: HTMLElement | null;
      body?: HTMLElement | null;
    } | null;
    let hops = 0;
    while (cursor && hops < 16) {
      hops += 1;
      if (cursor.nodeType === 1 && cursor.style) {
        return cursor as unknown as HTMLElement;
      }
      if (cursor.host && cursor.host.style) {
        return cursor.host;
      }
      if (cursor.parentElement) {
        cursor = cursor.parentElement as unknown as typeof cursor;
        continue;
      }
      if (cursor.parentNode) {
        cursor = cursor.parentNode as typeof cursor;
        continue;
      }
      if (cursor.documentElement && cursor.documentElement.style) {
        return cursor.documentElement;
      }
      if (cursor.body && cursor.body.style) {
        return cursor.body;
      }
      break;
    }
    const fallback = (pageDocument?.documentElement ??
      pageDocument?.body ??
      null) as HTMLElement | null;
    return fallback && fallback.style ? fallback : null;
  };

  const hideNodeOrContainer = (node: unknown, hideParent = false): void => {
    const candidate = hideParent
      ? ((node as { parentElement?: unknown; parentNode?: unknown } | null)
          ?.parentElement ??
        (node as { parentNode?: unknown } | null)?.parentNode ??
        node)
      : node;
    const container = resolveContainerElement(candidate);
    if (container) hideElement(container, true);
  };

  const isIgnoredTag = (tag: string): boolean =>
    tag === 'script' || tag === 'style' || tag === 'noscript';

  const getTagName = (element: {
    localName?: unknown;
    tagName?: unknown;
  }): string => {
    if (typeof element.localName === 'string') {
      return element.localName.toLowerCase();
    }
    if (typeof element.tagName === 'string') {
      return element.tagName.toLowerCase();
    }
    return '';
  };

  const isInIgnoredContainer = (node: unknown): boolean => {
    const asNode = node as {
      nodeType?: number;
      localName?: string;
      tagName?: string;
      parentElement?: {
        closest?: (selector: string) => Element | null;
        nodeType?: number;
        localName?: string;
        tagName?: string;
        parentNode?: unknown;
      } | null;
      parentNode?: unknown;
    } | null;
    if (!asNode || typeof asNode !== 'object') return false;
    if (asNode.nodeType === 1 && isIgnoredTag(getTagName(asNode))) return true;
    const parent = asNode.parentElement;
    if (parent && typeof parent.closest === 'function') {
      return Boolean(parent.closest('script,style,noscript'));
    }
    let cursor = (parent ?? asNode.parentNode ?? null) as {
      nodeType?: number;
      localName?: string;
      tagName?: string;
      parentNode?: unknown;
    } | null;
    let hops = 0;
    while (cursor && hops < 32) {
      hops += 1;
      if (cursor.nodeType === 1 && isIgnoredTag(getTagName(cursor))) {
        return true;
      }
      cursor = (cursor.parentNode ?? null) as typeof cursor;
    }
    return false;
  };

  const protectTextNode = (node: Text): void => {
    protect(
      node,
      'text',
      () => node.data,
      (value) => {
        node.data = value;
      },
    );
  };

  const protectField = (
    field: HTMLInputElement | HTMLTextAreaElement,
  ): void => {
    protect(
      field,
      'value',
      () => (typeof field.value === 'string' ? field.value : null),
      (value) => {
        field.value = value;
      },
    );
  };

  const protectAttributes = (element: HTMLElement): void => {
    if (typeof element.getAttribute !== 'function') return;
    if (
      typeof element.hasAttributes === 'function' &&
      !element.hasAttributes()
    ) {
      return;
    }
    for (let i = 0; i < maskedAttributes.length; i += 1) {
      const attribute = maskedAttributes[i]!;
      if (element.getAttribute(attribute) !== null) {
        protect(
          element,
          attribute,
          () => element.getAttribute(attribute),
          (value) => element.setAttribute(attribute, value),
        );
      }
    }
  };

  const mutationBudget = { scanned: 0, limit: maxMutationNodes };
  let mutationBudgetExhausted = false;

  const observeRoot = (root: object | null | undefined): void => {
    if (
      !root ||
      observedRoots.has(root) ||
      typeof MutationObserverCtor !== 'function'
    ) {
      return;
    }
    try {
      const observer = new MutationObserverCtor(handleMutations);
      observer.observe(root as Node, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['placeholder', 'title', 'alt', 'value'],
      });
      observedRoots.add(root);
      observers.push(observer);
    } catch {
      // Ignore non-Node mock objects or detached roots.
    }
  };

  const scanSubtree = (
    startNode: unknown,
    budget: { scanned: number; limit: number },
    includeStartSiblings = false,
  ): boolean => {
    if (!startNode || typeof startNode !== 'object') return false;
    const stack: Array<{ node: unknown; includeSiblings: boolean }> = [
      { node: startNode, includeSiblings: includeStartSiblings },
    ];
    const discoveredShadowRoots: object[] = [];
    let overflowed = false;

    while (stack.length > 0) {
      const frame = stack.pop()!;
      const current = frame.node as {
        nodeType?: number;
        data?: string;
        localName?: string;
        tagName?: string;
        firstChild?: unknown;
        nextSibling?: unknown;
        shadowRoot?: unknown;
        style?: CSSStyleDeclaration;
        value?: string;
        hasAttributes?: () => boolean;
        getAttribute?: (name: string) => string | null;
        setAttribute?: (name: string, value: string) => void;
      };
      if (!current || typeof current !== 'object') continue;

      if (budget.scanned >= budget.limit) {
        overflowed = true;
        hideNodeOrContainer(
          current,
          Boolean(frame.includeSiblings && current.nextSibling),
        );
        continue;
      }

      if (frame.includeSiblings && current.nextSibling) {
        stack.push({ node: current.nextSibling, includeSiblings: true });
      }

      const nodeType = current.nodeType;
      if (nodeType === 3) {
        budget.scanned += 1;
        protectTextNode(current as unknown as Text);
        continue;
      }

      if (nodeType === 1) {
        budget.scanned += 1;
        const tag = getTagName(current);
        if (isIgnoredTag(tag)) continue;

        if (tag === 'input' || tag === 'textarea') {
          protectField(
            current as unknown as HTMLInputElement | HTMLTextAreaElement,
          );
        }

        protectAttributes(current as unknown as HTMLElement);

        if (tag === 'canvas' || tag === 'video') {
          hideElement(current as unknown as HTMLElement, false);
        }

        if (current.shadowRoot && typeof current.shadowRoot === 'object') {
          const shadowRoot = current.shadowRoot as { firstChild?: unknown };
          discoveredShadowRoots.push(current.shadowRoot);
          if (shadowRoot.firstChild) {
            stack.push({ node: shadowRoot.firstChild, includeSiblings: true });
          }
        } else if (tag.includes('-') && customElementsRegistry?.get?.(tag)) {
          // Closed-root Web Components cannot be inspected. Hide their host
          // while masking, since its pixels may contain a tracked value.
          hideElement(current as unknown as HTMLElement, false);
        }

        if (current.firstChild) {
          stack.push({ node: current.firstChild, includeSiblings: true });
        }
        continue;
      }

      if (nodeType === 9 || nodeType === 11) {
        if (current.firstChild) {
          stack.push({ node: current.firstChild, includeSiblings: true });
        }
      }
    }

    for (let i = 0; i < discoveredShadowRoots.length; i += 1) {
      observeRoot(discoveredShadowRoots[i]);
    }
    return overflowed;
  };

  function handleMutations(records: MutationRecord[]): void {
    if (!active) return;
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i]!;
      if (record.type === 'characterData') {
        const target = record.target as Text;
        const existing = saved.get(target)?.get('text');
        if (existing && target.data === existing.masked) continue;
        if (isInIgnoredContainer(target)) continue;
        if (
          mutationBudgetExhausted ||
          mutationBudget.scanned >= mutationBudget.limit
        ) {
          mutationBudgetExhausted = true;
          hideNodeOrContainer(target, false);
          continue;
        }
        mutationBudget.scanned += 1;
        protectTextNode(target);
        continue;
      }

      if (record.type === 'attributes') {
        const target = record.target as HTMLElement;
        const attr = record.attributeName;
        if (attr === 'placeholder' || attr === 'title' || attr === 'alt') {
          const existing = saved.get(target)?.get(attr);
          if (existing && target.getAttribute?.(attr) === existing.masked) {
            continue;
          }
          if (
            mutationBudgetExhausted ||
            mutationBudget.scanned >= mutationBudget.limit
          ) {
            mutationBudgetExhausted = true;
            hideNodeOrContainer(target, false);
            continue;
          }
          mutationBudget.scanned += 1;
          protect(
            target,
            attr,
            () => target.getAttribute(attr),
            (value) => target.setAttribute(attr, value),
          );
          continue;
        }
        if (attr === 'value') {
          const tag = getTagName(target);
          if (tag === 'input' || tag === 'textarea') {
            const field = target as unknown as
              HTMLInputElement | HTMLTextAreaElement;
            const existing = saved.get(field)?.get('value');
            if (existing && field.value === existing.masked) continue;
            if (
              mutationBudgetExhausted ||
              mutationBudget.scanned >= mutationBudget.limit
            ) {
              mutationBudgetExhausted = true;
              hideNodeOrContainer(target, false);
              continue;
            }
            mutationBudget.scanned += 1;
            protectField(field);
          }
        }
        continue;
      }

      if (record.type === 'childList') {
        if (isInIgnoredContainer(record.target)) continue;
        const addedNodes = record.addedNodes;
        for (let j = 0; j < addedNodes.length; j += 1) {
          const added = addedNodes[j];
          if (!added) continue;
          if (
            mutationBudgetExhausted ||
            mutationBudget.scanned >= mutationBudget.limit
          ) {
            mutationBudgetExhausted = true;
            hideNodeOrContainer(added, false);
            continue;
          }
          if (scanSubtree(added, mutationBudget, false)) {
            mutationBudgetExhausted = true;
          }
        }
      }
    }
  }

  const handleFieldEvent = (event: Event): void => {
    if (!active) return;
    const rawTarget =
      typeof event.composedPath === 'function'
        ? (event.composedPath()[0] ?? event.target)
        : event.target;
    if (!rawTarget || typeof rawTarget !== 'object') return;
    const field = rawTarget as {
      localName?: string;
      tagName?: string;
      value?: unknown;
    };
    const tag = getTagName(field);
    if (
      (tag === 'input' || tag === 'textarea') &&
      typeof field.value === 'string'
    ) {
      protectField(field as unknown as HTMLInputElement | HTMLTextAreaElement);
    }
  };

  const patchValueSetter = (ctor: unknown): void => {
    if (typeof ctor !== 'function') return;
    const proto = (ctor as { prototype?: object }).prototype;
    if (!proto) return;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (
      !descriptor ||
      !descriptor.configurable ||
      typeof descriptor.set !== 'function' ||
      typeof descriptor.get !== 'function'
    ) {
      return;
    }
    const origGet = descriptor.get;
    const origSet = descriptor.set;
    try {
      Object.defineProperty(proto, 'value', {
        configurable: true,
        ...(descriptor.enumerable !== undefined
          ? { enumerable: descriptor.enumerable }
          : {}),
        get() {
          return origGet.call(this);
        },
        set(nextValue: string) {
          if (!active || internalWrite) {
            origSet.call(this, nextValue);
            return;
          }
          const strValue =
            nextValue === null || nextValue === undefined
              ? ''
              : String(nextValue);
          const owner = this as object;
          let fields = saved.get(owner);
          let state = fields?.get('value');
          const masked = redact(strValue);
          if (masked === strValue) {
            if (state && fields) {
              fields.delete('value');
              if (fields.size === 0) saved.delete(owner);
            }
            origSet.call(this, nextValue);
            return;
          }
          if (!fields) {
            fields = new Map();
            saved.set(owner, fields);
          }
          if (!state) {
            state = {
              original: strValue,
              masked,
              write: (value) => {
                origSet.call(owner, value);
              },
            };
            fields.set('value', state);
          } else {
            state.original = strValue;
            state.masked = masked;
          }
          origSet.call(this, masked);
        },
      });
      patchedDescriptors.push({ proto, descriptor });
    } catch {
      // Ignore frozen or non-configurable prototypes.
    }
  };

  const restore = (): void => {
    if (!active) return;
    active = false;
    for (const observer of observers) {
      try {
        observer.disconnect();
      } catch {
        // Ignore already disconnected observers.
      }
    }
    pageWindow.removeEventListener?.('input', handleFieldEvent, true);
    pageWindow.removeEventListener?.('change', handleFieldEvent, true);
    if (expiry !== undefined) pageWindow.clearTimeout?.(expiry);
    for (let i = patchedDescriptors.length - 1; i >= 0; i -= 1) {
      const entry = patchedDescriptors[i]!;
      try {
        Object.defineProperty(entry.proto, 'value', entry.descriptor);
      } catch {
        // Ignore restore errors on torn-down prototypes.
      }
    }
    patchedDescriptors.length = 0;
    for (const fields of saved.values()) {
      for (const state of fields.values()) {
        try {
          state.write(state.original);
        } catch {
          // Continue restoring remaining nodes.
        }
      }
    }
    saved.clear();
    for (const [media, state] of savedMedia) {
      try {
        media.style.visibility = state.visibility;
        if (state.hasOpacity) {
          if (state.opacity === undefined) {
            delete (media.style as unknown as Record<string, unknown>).opacity;
          } else {
            media.style.opacity = state.opacity;
          }
        }
      } catch {
        // Continue restoring remaining elements.
      }
    }
    savedMedia.clear();
    delete targetWindow[input.key];
  };

  targetWindow[input.key] = restore;
  const initialRoot =
    pageDocument?.documentElement ?? pageDocument?.body ?? pageDocument;
  scanSubtree(initialRoot, { scanned: 0, limit: maxNodes }, false);
  observeRoot(pageDocument);
  patchValueSetter(winGlobals.HTMLInputElement);
  patchValueSetter(winGlobals.HTMLTextAreaElement);
  pageWindow.addEventListener?.('input', handleFieldEvent, true);
  pageWindow.addEventListener?.('change', handleFieldEvent, true);
  const expiry = pageWindow.setTimeout?.(restore, input.ttlMs);
}

export function restoreScreenshotFrame(key: string): void {
  const target = window as unknown as Record<string, unknown>;
  const restore = target[key];
  if (typeof restore === 'function') (restore as () => void)();
}

export class BrowserSessionImpl implements BrowserSession {
  public readonly id: string;
  public readonly taskId: string;
  public isClosed = false;

  private readonly context: BrowserContext;
  private readonly tabs: PageTabManager;
  public get activePageId(): string {
    return this.tabs.activePageId;
  }
  private get page(): Page {
    return this.tabs.activePage;
  }
  private readonly recorder: SessionRecorder;
  private readonly recordingEnabled: boolean;
  private readonly maxRecordingBytes: number;
  private readonly recordingViewport: { width: number; height: number };
  private readonly nonSessionAuthenticationValues = new Set<string>();
  private readonly sensitiveAuthenticationValues: string[] = [];
  private readonly activeAuthValueSet = new Set<string>();
  private authValuesRevision = 0;
  private readonly sessionStorageKeysByOrigin = new Map<string, Set<string>>();
  private readonly sessionStorageValuesByOrigin = new Map<
    string,
    Map<string, string>
  >();
  private privateAuthentication = false;
  private readonly sessionStorageHistoryByOrigin = new Map<
    string,
    Map<string, string[]>
  >();
  private sessionStorageValueVersion = 0;
  private readonly screenshotMaskOrigins = new Set<string>();
  private readonly idlePollingSignatures = new Set<string>();
  private readonly pageIdsByPage = new WeakMap<Page, string>();
  private readonly idlePollingCountsByPage = new Map<
    string,
    Map<string, { count: number; lastAt: number; intervalMs?: number }>
  >();
  private readonly pendingIdleRequestsByPage = new Map<
    string,
    Map<string, Request[]>
  >();
  private readonly pendingActionPollRequestsByPage = new Map<
    string,
    Map<string, Request[]>
  >();
  private toolExecutionInProgress = false;
  private recordingPublicationSynchronized = false;
  private recordingBarrierFailed = false;
  private pauseRecordingAfterPrivateAuthentication = false;
  private dropRrwebThroughTimestamp = 0;
  private rrwebEvents: unknown[] = [];
  private rrwebEventBytes: number[] = [];
  private rrwebRawBytes = 0;
  private rrwebGeneration = 0;
  private rrwebSliceHandle: ReturnType<typeof setImmediate> | null = null;
  private rrwebPendingBatches: PendingRrwebBatch[] = [];
  private rrwebPendingEventCount = 0;
  private rrwebCurrentIntake: ActiveRrwebIntake | null = null;
  private rrwebQueuedRescanValues = new Set<string>();
  private rrwebQueuedRescanTargetCount = 0;
  private rrwebActiveRescan: ActiveRrwebRescan | null = null;
  private rrwebDrainWaiters: Array<() => void> = [];
  private recordingStatus: 'recording' | 'available' | 'degraded' = 'recording';
  private recordingError: string | null = null;
  private recordingStartedAt: number | null = null;
  private recordingEndedAt: number | null = null;
  private recordingStopped = false;
  /** Images/fonts/stylesheets the recorded pages loaded (replay needs them). */
  private readonly replayAssets: ReplayAssetCollector | null;
  private readonly policy: PolicyInterceptor;
  private readonly waiter: WaitAndRecoveryManager;
  private readonly executor: ToolExecutor;
  private currentSnapshot: BrowserSnapshot | null = null;
  private stateVersion = 1;
  private taskDataReleased = false;
  private readonly abortController = new AbortController();
  private onClosed: ((session: BrowserSessionImpl) => void) | undefined;
  // Serialize all state-changing tool dispatch and snapshot refreshes in a
  // browser session. Otherwise two concurrent uses of the *same* approved
  // snapshot can both click even after the first action was consumed.
  private operationTail: Promise<void> = Promise.resolve();

  private async withSessionLock<T>(operation: () => Promise<T>): Promise<T> {
    const preceding = this.operationTail;
    let release!: () => void;
    this.operationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await preceding;
    try {
      if (this.isClosed)
        throw new Error(`BrowserSession '${this.id}' is closed.`);
      return await operation();
    } finally {
      release();
    }
  }

  /** Frames sent by any WebSocket of this context: write-channel evidence. */
  private socketFramesSent = 0;
  private trackSocketFrames(page: Page): void {
    if (typeof page.on !== 'function') return;
    page.on('websocket', (socket) => {
      socket.on('framesent', () => {
        if (!this.taskDataReleased) this.socketFramesSent++;
      });
    });
  }

  private clearIdlePollingState(): void {
    this.idlePollingSignatures.clear();
    this.idlePollingCountsByPage.clear();
    this.pendingIdleRequestsByPage.clear();
    this.pendingActionPollRequestsByPage.clear();
  }

  public getActionReadFailures(
    sinceMs: number,
    throughMs = Date.now(),
    pageIds: readonly string[] = [],
  ) {
    if (this.taskDataReleased || this.privateAuthentication) {
      return { items: [], omitted: 0 };
    }
    const pages = pageIds.flatMap((pageId) => {
      const page = this.tabs.getPageById(pageId);
      return page ? [page] : [];
    });
    if (!pages.length) return { items: [], omitted: 0 };
    return collectActionReadFailures(
      this.recorder.getRawNetworkForPages(pages),
      sinceMs,
      throughMs,
    );
  }

  /** Records autonomous XHR/fetch requests emitted while idle between tools. */
  private recordIdlePollingRequest(page: Page, req: Request): void {
    if (this.taskDataReleased || this.isClosed || this.privateAuthentication) {
      return;
    }
    if (!this.policy.checkActivePageOrigin(safePageUrl(page)).allowed) {
      return;
    }
    try {
      const resourceType =
        typeof req.resourceType === 'function'
          ? req.resourceType().toLowerCase()
          : '';
      if (resourceType !== 'xhr' && resourceType !== 'fetch') return;
      const method =
        typeof req.method === 'function' ? req.method().toUpperCase() : '';
      if (!['GET', 'HEAD', 'POST'].includes(method)) return;
      const rawUrl = typeof req.url === 'function' ? req.url() : '';
      if (!rawUrl) return;
      const safeUrl = sanitizeUrl(
        this.recorder.redactAuthenticationText(rawUrl),
      );
      const signature = normalizePollingSignature(method, safeUrl);
      if (!signature || signature.length > MAX_IDLE_POLLING_SIGNATURE_LENGTH)
        return;
      const pageId = this.pageIdsByPage.get(page);
      if (!pageId) return;
      if (!this.idlePollingCountsByPage.has(pageId)) {
        if (this.idlePollingCountsByPage.size >= MAX_IDLE_POLLING_PAGES) {
          const oldest = this.idlePollingCountsByPage.keys().next().value;
          if (oldest !== undefined) {
            this.idlePollingCountsByPage.delete(oldest);
            this.pendingIdleRequestsByPage.delete(oldest);
            this.pendingActionPollRequestsByPage.delete(oldest);
          }
        }
      }
      const counts =
        this.idlePollingCountsByPage.get(pageId) ??
        new Map<
          string,
          {
            count: number;
            lastAt: number;
            intervalMs?: number;
          }
        >();
      const previous = counts.get(signature);
      const now = Date.now();
      const interval = previous ? now - previous.lastAt : undefined;
      if (this.toolExecutionInProgress) {
        const expected = previous?.intervalMs;
        const matchesCadence = Boolean(
          previous &&
          previous.count >= 2 &&
          expected !== undefined &&
          interval !== undefined &&
          interval >= Math.max(25, expected * 0.5) &&
          interval <= expected * 1.5,
        );
        if (!matchesCadence) {
          this.pendingActionPollRequestsByPage.get(pageId)?.delete(signature);
          return;
        }
        const candidatesBySignature =
          this.pendingActionPollRequestsByPage.get(pageId) ??
          new Map<string, Request[]>();
        const candidates = candidatesBySignature.get(signature) ?? [];
        if (candidates.length >= 2) this.recorder.markIdlePollingRequest(req);
        candidates.push(req);
        if (candidates.length > 2) candidates.shift();
        candidatesBySignature.set(signature, candidates);
        this.pendingActionPollRequestsByPage.set(pageId, candidatesBySignature);
        if (interval !== undefined && expected !== undefined)
          counts.set(signature, {
            count: previous!.count + 1,
            lastAt: now,
            intervalMs: Math.round((expected + interval) / 2),
          });
        return;
      }
      const withinWindow =
        previous &&
        interval !== undefined &&
        interval <= IDLE_POLLING_REPEAT_WINDOW_MS;
      const nextCount = previous && withinWindow ? previous.count + 1 : 1;
      const intervalMs =
        withinWindow && interval !== undefined
          ? previous.intervalMs === undefined
            ? interval
            : Math.round((previous.intervalMs + interval) / 2)
          : undefined;
      const pendingBySignature =
        this.pendingIdleRequestsByPage.get(pageId) ??
        new Map<string, Request[]>();
      const pending = withinWindow
        ? (pendingBySignature.get(signature) ?? [])
        : [];
      if (withinWindow && nextCount >= 2) {
        for (const idleRequest of pending)
          this.recorder.markIdlePollingRequest(idleRequest);
        this.recorder.markIdlePollingRequest(req);
      }
      pending.push(req);
      if (pending.length > 2) pending.shift();
      pendingBySignature.set(signature, pending);
      this.pendingIdleRequestsByPage.set(pageId, pendingBySignature);
      if (!previous && counts.size >= MAX_IDLE_POLLING_SIGNATURES) {
        const oldest = counts.keys().next().value;
        if (oldest !== undefined) {
          counts.delete(oldest);
          this.pendingIdleRequestsByPage.delete(oldest);
          this.pendingActionPollRequestsByPage.get(pageId)?.delete(oldest);
        }
      }
      counts.delete(signature);
      counts.set(signature, {
        count: nextCount,
        lastAt: now,
        ...(intervalMs === undefined ? {} : { intervalMs }),
      });
      this.idlePollingCountsByPage.set(pageId, counts);
      if (method === 'HEAD' || this.idlePollingSignatures.has(signature))
        return;
      if (this.idlePollingSignatures.size >= MAX_IDLE_POLLING_SIGNATURES) {
        const oldest = this.idlePollingSignatures.values().next().value;
        if (oldest !== undefined) this.idlePollingSignatures.delete(oldest);
      }
      this.idlePollingSignatures.add(signature);
    } catch {
      // Non-blocking: ignore malformed request doubles or closing pages.
    }
  }

  constructor(
    id: string,
    options: BrowserSessionOptions,
    context: BrowserContext,
    page: Page,
    pageId: string,
    recorder = createSessionRecorder(options),
    onClosed?: (session: BrowserSessionImpl) => void,
  ) {
    this.id = id;
    this.taskId = options.taskId;
    this.context = context;
    this.recorder = recorder;
    this.onClosed = onClosed;
    this.recorder.attachDialogListener(context);
    for (const origin of options.allowedOrigins ?? []) {
      try {
        this.screenshotMaskOrigins.add(new URL(origin).origin);
      } catch {
        // An invalid origin never becomes trusted for screenshot masking.
      }
    }
    for (const cookie of options.approvedAuthState?.cookies ?? [])
      this.rememberAuthenticationValue(cookie.value);
    for (const entry of options.approvedAuthState?.origins ?? []) {
      for (const item of entry.localStorage)
        this.rememberAuthenticationValue(item.value);
      this.rememberSessionStorageValues(
        entry.origin,
        entry.sessionStorage ?? [],
      );
    }

    this.policy = new PolicyInterceptor({
      mode: options.mode,
      allowedOrigins: options.allowedOrigins,
      restrictedPaths: options.restrictedPaths,
      writeScope: options.writeScope,
    });

    this.recordingEnabled = options.enableRecording === true;
    this.maxRecordingBytes = options.maxRecordingBytes ?? 20 * 1024 * 1024;
    this.recordingViewport = options.viewport ?? { width: 1280, height: 720 };

    this.pageIdsByPage.set(page, pageId);
    trackContextMainDocumentResponses(context);
    this.recorder.attachToPage(page);
    trackPageMainDocumentResponses(page, (req) =>
      this.recordIdlePollingRequest(page, req),
    );
    this.trackSocketFrames(page);

    const telemetryFilter = createOriginTelemetryFilter(options.allowedOrigins);
    if (this.recordingEnabled) {
      this.replayAssets = new ReplayAssetCollector({
        isSensitiveUrl: (url) =>
          this.recorder.redactAuthenticationText(url) !== url,
        ...(telemetryFilter ?? {}),
      });
      this.replayAssets.attach(context);
    } else this.replayAssets = null;

    this.waiter = new WaitAndRecoveryManager({
      defaultActionTimeoutMs: options.defaultActionTimeoutMs,
      navigationTimeoutMs: options.navigationTimeoutMs,
    });

    this.executor = new ToolExecutor();

    // Manage tab registry, opener-chain close fallback, and policy-gated switching.
    this.tabs = new PageTabManager({
      context,
      initialPage: page,
      initialPageId: pageId,
      policy: this.policy,
      redactText: (value) => this.recorder.redactAuthenticationText(value),
      onPageClosed: (closedPageId) => {
        this.idlePollingCountsByPage.delete(closedPageId);
        this.pendingIdleRequestsByPage.delete(closedPageId);
        this.pendingActionPollRequestsByPage.delete(closedPageId);
        if (this.currentSnapshot?.pageId === closedPageId)
          this.currentSnapshot = null;
      },
      onPageRegistered: (newPage, newPageId) => {
        this.pageIdsByPage.set(newPage, newPageId);
        this.recorder.attachToPage(newPage);
        trackPageMainDocumentResponses(newPage, (req) =>
          this.recordIdlePollingRequest(newPage, req),
        );
        this.trackSocketFrames(newPage);
      },
    });
  }

  private async rememberCurrentSessionStorage(
    options: {
      allPages?: boolean;
      page?: Page;
    } = {},
  ): Promise<boolean> {
    if (typeof this.context.exposeBinding !== 'function') return true;
    try {
      const collectTargets = (): Array<{
        target: Page | Frame;
        isChild: boolean;
      }> => {
        const pages = options.page
          ? [options.page]
          : options.allPages && typeof this.context.pages === 'function'
            ? this.context.pages()
            : [this.page];
        const seen = new Set<Page | Frame>();
        const entries: Array<{ target: Page | Frame; isChild: boolean }> = [];
        for (const page of pages) {
          const pageFrames =
            typeof page.frames === 'function' ? page.frames() : [];
          let mainFrame: Page | Frame = page;
          if (typeof page.mainFrame === 'function') {
            try {
              mainFrame = page.mainFrame();
            } catch {
              mainFrame = pageFrames[0] ?? page;
            }
          } else if (pageFrames.length > 0) {
            mainFrame = pageFrames[0]!;
          }
          const list: Array<Page | Frame> = pageFrames.length
            ? pageFrames
            : [page];
          for (const target of list) {
            if (seen.has(target)) continue;
            seen.add(target);
            let isChild = false;
            if (target !== page && target !== mainFrame) {
              if (
                'parentFrame' in target &&
                typeof target.parentFrame === 'function'
              ) {
                try {
                  isChild = target.parentFrame() !== null;
                } catch {
                  isChild = true;
                }
              } else {
                isChild = true;
              }
            }
            entries.push({ target, isChild });
          }
        }
        return entries;
      };
      const monitorKeys = sessionStorageMonitorKeys(this.context);
      const gone = (target: Page | Frame): boolean => {
        try {
          return 'isDetached' in target &&
            typeof target.isDetached === 'function'
            ? target.isDetached()
            : typeof (target as Page).isClosed === 'function' &&
                (target as Page).isClosed();
        } catch {
          return true;
        }
      };
      const originOf = (target: Page | Frame): string => {
        try {
          const url = new URL(target.url());
          if (url.protocol === 'http:' || url.protocol === 'https:') {
            return url.origin;
          }
        } catch {
          // Opaque origins have no sessionStorage.
        }
        return '';
      };

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const beforeEntries = collectTargets();
        const beforeTargets = beforeEntries.map((entry) => entry.target);
        const stableByTarget = await Promise.all(
          beforeEntries.map(async ({ target, isChild }) => {
            if (gone(target)) return true;
            const origin = originOf(target);
            const tracked = origin
              ? this.sessionStorageKeysByOrigin.get(origin)
              : undefined;
            if (
              !this.privateAuthentication &&
              isChild &&
              tracked === undefined
            ) {
              return true;
            }
            try {
              const items = await captureSessionStorageFromPage(
                target,
                approvedSessionStorageMarkerKeys(this.context),
                monitorKeys,
                tracked ? [...tracked] : this.privateAuthentication ? null : [],
                false,
              );
              if (origin && items.length) {
                if (this.privateAuthentication)
                  this.rememberSessionStorageValues(origin, items);
                else
                  for (const item of items)
                    this.noteSessionStorageMutation(
                      origin,
                      item.name,
                      item.value,
                    );
              }
              return true;
            } catch {
              // A busy or navigating target can invalidate only this observation.
              return false;
            }
          }),
        );
        const afterEntries = collectTargets();
        const afterTargets = afterEntries.map((entry) => entry.target);
        const beforeAccountedFor = beforeEntries.every(
          ({ target, isChild }) =>
            afterTargets.includes(target) || (isChild && gone(target)),
        );
        const afterAccountedFor = afterEntries.every(({ target, isChild }) => {
          if (beforeTargets.includes(target)) return true;
          if (!isChild) return false;
          if (gone(target)) return true;
          if (this.privateAuthentication) return false;
          const origin = originOf(target);
          return (
            !origin || this.sessionStorageKeysByOrigin.get(origin) === undefined
          );
        });
        if (
          stableByTarget.every(Boolean) &&
          beforeAccountedFor &&
          afterAccountedFor
        )
          return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private sessionStorageKeys(origin: string): string[] {
    return [...(this.sessionStorageKeysByOrigin.get(origin) ?? [])];
  }

  private registerSessionStorageValue(
    origin: string,
    name: string,
    value: string,
    deferRefresh = false,
  ): boolean {
    let names = this.sessionStorageKeysByOrigin.get(origin);
    if (!names) {
      names = new Set<string>();
      this.sessionStorageKeysByOrigin.set(origin, names);
    }
    names.add(name);
    let values = this.sessionStorageValuesByOrigin.get(origin);
    if (!values) {
      values = new Map<string, string>();
      this.sessionStorageValuesByOrigin.set(origin, values);
    }
    const previous = values.get(name);
    if (value.length < 8) values.delete(name);
    else {
      values.set(name, value);
      let histories = this.sessionStorageHistoryByOrigin.get(origin);
      if (!histories) {
        histories = new Map<string, string[]>();
        this.sessionStorageHistoryByOrigin.set(origin, histories);
      }
      const history = (histories.get(name) ?? []).filter(
        (item) => item !== value,
      );
      history.push(value);
      histories.set(name, history.slice(-SESSION_STORAGE_VALUE_HISTORY));
    }
    if (previous !== values.get(name)) {
      this.sessionStorageValueVersion += 1;
      if (!deferRefresh) this.refreshAuthenticationValues();
      if (values.has(name)) void this.recorder.discardTrace(this.context);
      return true;
    }
    return false;
  }

  private refreshAuthenticationValues(): void {
    const nextValues = new Set(this.nonSessionAuthenticationValues);
    for (const originValues of this.sessionStorageValuesByOrigin.values())
      for (const value of originValues.values()) nextValues.add(value);
    for (const histories of this.sessionStorageHistoryByOrigin.values())
      for (const history of histories.values())
        for (const value of history) nextValues.add(value);

    const addedValues: string[] = [];
    const removedValues: string[] = [];
    for (const value of nextValues) {
      if (!this.activeAuthValueSet.has(value)) addedValues.push(value);
    }
    for (const value of this.activeAuthValueSet) {
      if (!nextValues.has(value)) removedValues.push(value);
    }

    if (addedValues.length === 0 && removedValues.length === 0) return;

    // If any sensitive value slides out of the active window while earlier
    // rrweb batches are still queued for intake, retain it on those already-
    // queued batches so their redaction matches synchronous arrival semantics.
    if (removedValues.length > 0 && this.rrwebPendingBatches.length > 0) {
      for (let i = 0; i < this.rrwebPendingBatches.length; i += 1) {
        const pendingBatch = this.rrwebPendingBatches[i]!;
        if (!pendingBatch.extraValues) {
          pendingBatch.extraValues = new Set<string>();
        }
        for (let j = 0; j < removedValues.length; j += 1) {
          pendingBatch.extraValues.add(removedValues[j]!);
        }
        pendingBatch.compiledRedactor = null;
      }
    }

    this.activeAuthValueSet.clear();
    for (const value of nextValues) this.activeAuthValueSet.add(value);
    this.authValuesRevision += 1;

    this.sensitiveAuthenticationValues.splice(
      0,
      this.sensitiveAuthenticationValues.length,
      ...nextValues,
    );
    this.recorder.replaceAuthenticationValues(
      this.sensitiveAuthenticationValues,
    );

    // No newly added secret values: active matcher is updated for future text
    // and historical rrweb rescan can be skipped in O(1).
    if (addedValues.length === 0) return;

    if (this.rrwebCurrentIntake) {
      for (let i = 0; i < addedValues.length; i += 1) {
        this.rrwebCurrentIntake.missedValues.add(addedValues[i]!);
      }
    }
    if (this.rrwebEvents.length > 0) {
      for (let i = 0; i < addedValues.length; i += 1) {
        this.rrwebQueuedRescanValues.add(addedValues[i]!);
      }
      this.rrwebQueuedRescanTargetCount = this.rrwebEvents.length;
    }
    if (this.hasPendingRrwebWork()) {
      this.scheduleRrwebSlice();
    }
  }

  private redactRrwebValue(value: unknown): unknown {
    return redactValueSync(value, this.recorder.getAuthTextRedactor());
  }

  private hasPendingRrwebWork(): boolean {
    return (
      this.rrwebCurrentIntake !== null ||
      this.rrwebPendingBatches.length > 0 ||
      this.rrwebActiveRescan !== null ||
      this.rrwebQueuedRescanValues.size > 0
    );
  }

  private clearPendingIntake(): void {
    this.rrwebPendingBatches = [];
    this.rrwebPendingEventCount = 0;
    this.rrwebCurrentIntake = null;
  }

  private resolveRrwebDrainWaiters(): void {
    if (this.rrwebDrainWaiters.length === 0) return;
    const waiters = this.rrwebDrainWaiters;
    this.rrwebDrainWaiters = [];
    for (let i = 0; i < waiters.length; i += 1) {
      waiters[i]!();
    }
  }

  private resetRrwebState(): void {
    this.rrwebGeneration += 1;
    if (this.rrwebSliceHandle !== null) {
      clearImmediate(this.rrwebSliceHandle);
      this.rrwebSliceHandle = null;
    }
    this.clearPendingIntake();
    this.rrwebQueuedRescanValues.clear();
    this.rrwebQueuedRescanTargetCount = 0;
    this.rrwebActiveRescan = null;
    this.rrwebEvents = [];
    this.rrwebEventBytes = [];
    this.rrwebRawBytes = 0;
    this.resolveRrwebDrainWaiters();
  }

  private handleRrwebError(error: unknown): void {
    this.recordingStatus = 'degraded';
    this.recordingError = `rrweb recording failed: ${(error as Error).message || 'unknown error'}`;
    this.stopRrwebRecording();
    this.clearPendingIntake();
    if (!this.hasPendingRrwebWork()) {
      this.resolveRrwebDrainWaiters();
    }
  }

  private getIntakeRedactorForBatch(
    batch: PendingRrwebBatch,
  ): AuthTextRedactor {
    if (!batch.extraValues || batch.extraValues.size === 0) {
      return this.recorder.getAuthTextRedactor();
    }
    if (
      batch.compiledRedactor &&
      batch.compiledAuthRevision === this.authValuesRevision
    ) {
      return batch.compiledRedactor;
    }
    const combined = new Set<string>(this.sensitiveAuthenticationValues);
    for (const value of batch.extraValues) combined.add(value);
    const compiled = compileAuthTextRedactor([...combined]);
    batch.compiledRedactor = compiled;
    batch.compiledAuthRevision = this.authValuesRevision;
    return compiled;
  }

  private advanceRrwebIntake(maxSteps: number, deadline?: number): void {
    let stepsRemaining = maxSteps;
    while (stepsRemaining > 0) {
      if (deadline !== undefined && performance.now() >= deadline) return;

      if (!this.rrwebCurrentIntake) {
        let nextItem: unknown = undefined;
        let sourceBatch: PendingRrwebBatch | null = null;
        while (this.rrwebPendingBatches.length > 0) {
          const head = this.rrwebPendingBatches[0]!;
          if (head.index >= head.items.length) {
            this.rrwebPendingBatches.shift();
            continue;
          }
          const candidate = head.items[head.index];
          head.index += 1;
          this.rrwebPendingEventCount = Math.max(
            0,
            this.rrwebPendingEventCount - 1,
          );
          if (head.index >= head.items.length) {
            this.rrwebPendingBatches.shift();
          }
          if (
            candidate &&
            typeof candidate === 'object' &&
            !Array.isArray(candidate)
          ) {
            nextItem = candidate;
            sourceBatch = head;
            break;
          }
        }
        if (!sourceBatch) return;
        const redactor = this.getIntakeRedactorForBatch(sourceBatch);
        this.rrwebCurrentIntake = {
          cursor: new IterativeValueCursor(nextItem, redactor, true),
          missedValues: new Set<string>(),
        };
      }

      const intake = this.rrwebCurrentIntake;
      const finished = intake.cursor.step(stepsRemaining, deadline);
      stepsRemaining -= Math.max(1, intake.cursor.lastStepCount);
      if (!finished) return;

      const result = intake.cursor.getResult();
      if (intake.missedValues.size > 0) {
        const missed = [...intake.missedValues];
        intake.missedValues.clear();
        const deltaRedactor = compileAuthTextRedactor(missed);
        if (!deltaRedactor.isEmpty) {
          intake.cursor = new IterativeValueCursor(
            result.value,
            deltaRedactor,
            true,
          );
          continue;
        }
      }

      const safeItem = result.value;
      let eventBytes = result.bytes;
      this.rrwebCurrentIntake = null;
      if (
        !safeItem ||
        typeof safeItem !== 'object' ||
        Array.isArray(safeItem)
      ) {
        continue;
      }
      const event = safeItem as { timestamp?: unknown };
      const timestamp = event.timestamp;
      if (
        typeof timestamp !== 'number' ||
        !Number.isFinite(timestamp) ||
        timestamp <= this.dropRrwebThroughTimestamp
      ) {
        continue;
      }
      // Cross-document streams can restart their clock; keep one monotonic
      // timeline so replay and anchors cannot move backwards.
      const normalizedTimestamp = Math.max(
        timestamp,
        this.recordingEndedAt ?? timestamp,
      );
      if (normalizedTimestamp !== timestamp) {
        (event as { timestamp: number }).timestamp = normalizedTimestamp;
        eventBytes = Math.max(
          0,
          eventBytes +
            numberJsonLength(normalizedTimestamp) -
            numberJsonLength(timestamp),
        );
      }
      this.recordingStartedAt ??= normalizedTimestamp;
      this.recordingEndedAt = normalizedTimestamp;
      this.rrwebEvents.push(safeItem);
      this.rrwebEventBytes.push(eventBytes);
      this.rrwebRawBytes += eventBytes;
      if (this.rrwebRawBytes > this.maxRecordingBytes) {
        this.recordingStatus = 'degraded';
        this.recordingError = `rrweb recording exceeded ${this.maxRecordingBytes} bytes; recording stopped and the recorded part was kept.`;
        this.stopRrwebRecording();
        this.clearPendingIntake();
        return;
      }
    }
  }

  private advanceRrwebRescan(deadline: number): void {
    while (performance.now() < deadline) {
      if (!this.rrwebActiveRescan) {
        if (this.rrwebQueuedRescanValues.size === 0) return;
        const values = [...this.rrwebQueuedRescanValues];
        this.rrwebQueuedRescanValues.clear();
        const targetCount = Math.min(
          this.rrwebQueuedRescanTargetCount,
          this.rrwebEvents.length,
        );
        this.rrwebQueuedRescanTargetCount = 0;
        if (targetCount <= 0 || values.length === 0) continue;
        const redactor = compileAuthTextRedactor(values);
        if (redactor.isEmpty) continue;
        this.rrwebActiveRescan = {
          redactor,
          index: 0,
          targetCount,
          cursor: null,
        };
      }

      const job = this.rrwebActiveRescan;
      if (
        job.index >= job.targetCount ||
        job.index >= this.rrwebEvents.length
      ) {
        this.rrwebActiveRescan = null;
        continue;
      }

      if (!job.cursor) {
        job.cursor = new IterativeValueCursor(
          this.rrwebEvents[job.index],
          job.redactor,
          true,
        );
      }
      const finished = job.cursor.step(Number.MAX_SAFE_INTEGER, deadline);
      if (!finished) return;

      const result = job.cursor.getResult();
      if (result.changed) {
        this.rrwebEvents[job.index] = result.value;
        const prevBytes = this.rrwebEventBytes[job.index] ?? 0;
        this.rrwebEventBytes[job.index] = result.bytes;
        this.rrwebRawBytes = Math.max(
          0,
          this.rrwebRawBytes + (result.bytes - prevBytes),
        );
      }
      job.cursor = null;
      job.index += 1;
    }
  }

  private scheduleRrwebSlice(): void {
    if (this.rrwebSliceHandle !== null || this.taskDataReleased) return;
    const generation = this.rrwebGeneration;
    this.rrwebSliceHandle = setImmediate(() => {
      this.rrwebSliceHandle = null;
      this.pumpRrwebSlice(generation);
    });
  }

  private pumpRrwebSlice(generation: number): void {
    if (generation !== this.rrwebGeneration || this.taskDataReleased) return;
    const deadline = performance.now() + RRWEB_SLICE_BUDGET_MS;
    try {
      if (this.rrwebCurrentIntake || this.rrwebPendingBatches.length > 0) {
        this.advanceRrwebIntake(Number.MAX_SAFE_INTEGER, deadline);
      }
      if (
        !this.rrwebCurrentIntake &&
        this.rrwebPendingBatches.length === 0 &&
        (this.rrwebActiveRescan || this.rrwebQueuedRescanValues.size > 0) &&
        performance.now() < deadline
      ) {
        this.advanceRrwebRescan(deadline);
      }
    } catch (error) {
      this.handleRrwebError(error);
    }
    if (generation !== this.rrwebGeneration || this.taskDataReleased) return;
    if (this.hasPendingRrwebWork()) {
      this.scheduleRrwebSlice();
    } else {
      this.resolveRrwebDrainWaiters();
    }
  }

  private async drainRrwebPipeline(): Promise<void> {
    while (this.hasPendingRrwebWork() && !this.taskDataReleased) {
      this.scheduleRrwebSlice();
      await new Promise<void>((resolve) => {
        this.rrwebDrainWaiters.push(resolve);
      });
    }
  }

  /** Context binding target: bounded batches of rrweb events from any page. */
  public addRrwebEvents(batch: unknown): void {
    if (
      this.taskDataReleased ||
      this.isClosed ||
      !this.recordingEnabled ||
      this.recordingStopped ||
      this.recordingPublicationSynchronized ||
      this.privateAuthentication ||
      this.pauseRecordingAfterPrivateAuthentication
    )
      return;
    if (!Array.isArray(batch) || batch.length === 0) return;

    const items = batch.slice();
    const nextPendingEvents = this.rrwebPendingEventCount + items.length;
    const minProjectedBytes =
      this.rrwebRawBytes + nextPendingEvents * RRWEB_MIN_EVENT_BYTES;
    if (
      this.rrwebPendingBatches.length >= RRWEB_MAX_PENDING_BATCHES ||
      nextPendingEvents > RRWEB_MAX_PENDING_EVENTS ||
      (this.rrwebPendingBatches.length > 0 &&
        minProjectedBytes > this.maxRecordingBytes * 2)
    ) {
      this.recordingStatus = 'degraded';
      this.recordingError = `rrweb recording exceeded ${this.maxRecordingBytes} bytes; recording stopped and the recorded part was kept.`;
      this.stopRrwebRecording();
      if (this.hasPendingRrwebWork()) this.scheduleRrwebSlice();
      return;
    }

    const wasIdle =
      this.rrwebCurrentIntake === null &&
      this.rrwebPendingBatches.length === 0 &&
      this.rrwebActiveRescan === null &&
      this.rrwebQueuedRescanValues.size === 0 &&
      this.rrwebSliceHandle === null;

    this.rrwebPendingBatches.push({
      items,
      index: 0,
      extraValues: null,
      compiledRedactor: null,
      compiledAuthRevision: -1,
    });
    this.rrwebPendingEventCount = nextPendingEvents;

    if (wasIdle) {
      try {
        this.advanceRrwebIntake(RRWEB_SYNC_INLINE_NODE_BUDGET);
      } catch (error) {
        this.handleRrwebError(error);
        return;
      }
    }

    if (this.hasPendingRrwebWork()) {
      this.scheduleRrwebSlice();
    }
  }

  public markRecordingDegraded(message: string): void {
    if (this.taskDataReleased) return;
    this.recordingStatus = 'degraded';
    this.recordingError = message;
    this.stopRrwebRecording();
  }

  public isPageAllowedForRecording(page: Page | null | undefined): boolean {
    return this.tabs.isPageAllowed(page);
  }

  private stopRrwebRecording(): void {
    if (!this.recordingEnabled || this.recordingStopped) return;
    this.recordingStopped = true;
    this.replayAssets?.stop();
    for (const page of this.tabs.getPages()) {
      void page
        .evaluate(() => {
          const stop = (window as { __localqa_rrweb_stop?: unknown })
            .__localqa_rrweb_stop;
          if (typeof stop === 'function') stop();
        })
        .catch(() => {});
    }
  }

  /** Ask every page to flush its pending rrweb batch before snapshotting,
   * and let the asset bodies being read finish. */
  public async flushRecording(): Promise<void> {
    if (!this.recordingEnabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([
          ...(this.recordingStopped
            ? []
            : this.tabs
                .getPages()
                .filter((page) => this.tabs.isPageAllowed(page))
          ).map((page) =>
            page
              .evaluate(() => {
                const flush = (window as { __localqa_rrweb_flush?: unknown })
                  .__localqa_rrweb_flush;
                if (typeof flush === 'function') return flush();
              })
              .catch(() => {}),
          ),
          this.replayAssets?.settle(),
        ]),
        // A crashed or wedged page must not hold the task finish open.
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    const storageStable = await this.rememberCurrentSessionStorage({
      allPages: true,
    });
    // A flaky tab suppresses only this recording, not later session work.
    this.recordingPublicationSynchronized = true;
    this.recordingBarrierFailed = !storageStable;
    this.stopRrwebRecording();
    this.replayAssets?.stop();
    this.recorder.freezeRecording();
    if (!this.isClosed) {
      await this.drainRrwebPipeline();
    }
  }

  public async getRecording(): Promise<SessionRecording | null> {
    if (!this.recordingEnabled) return null;
    return this.withSessionLock(async () => {
      const storageStable = await this.rememberCurrentSessionStorage({
        allPages: true,
      });
      const storageCheckFailed = !storageStable || this.recordingBarrierFailed;
      // Failure is scoped to this publication attempt; a later retry may work.
      this.recordingBarrierFailed = false;
      if (
        storageCheckFailed ||
        (sessionStorageMonitorKeys(this.context).bindingName !== null &&
          !this.recordingPublicationSynchronized)
      )
        return null;
      await this.drainRrwebPipeline();
      if (this.taskDataReleased || this.isClosed) return null;
      const assets = this.replayAssets?.snapshot() ?? {
        urls: [],
        files: [],
        skipped: 0,
      };
      return {
        events: this.rrwebEvents.map((event) => ({ ...(event as object) })),
        consoleEntries: this.recorder.getRecordingConsoleEntries(),
        networkEntries: this.recorder.getRecordingNetworkEntries(),
        status: this.recordingStatus,
        error: this.recordingError,
        notes: [
          ...this.recorder.getRecordingNotes(),
          ...(assets.skipped > 0
            ? [
                `${assets.skipped} replay asset(s) over the size limits were not saved; the replay loads them from the target.`,
              ]
            : []),
        ],
        assets: { urls: assets.urls, files: assets.files },
        startedAt: this.recordingStartedAt
          ? new Date(this.recordingStartedAt).toISOString()
          : null,
        endedAt: this.recordingEndedAt
          ? new Date(this.recordingEndedAt).toISOString()
          : null,
        viewport: { ...this.recordingViewport },
      };
    });
  }

  public getPageById(id: string): Page | undefined {
    return this.tabs.getPageById(id);
  }

  public getPageId(page: Page): string | undefined {
    return this.tabs.getPageId(page);
  }

  private async writeActionAudit(entry: ActionAuditEntry): Promise<void> {
    if (
      this.recorder.recordActionAudit ===
      SessionRecorder.prototype.recordActionAudit
    ) {
      await this.recorder.recordActionAuditAsync(entry);
    } else {
      await this.recorder.recordActionAudit(entry);
    }
  }

  public async executeTool(
    toolCall: ToolCall,
    options?: BrowserExecuteToolOptions,
  ): Promise<ToolResult> {
    options?.onWritePhase?.('pre_dispatch');
    return this.withSessionLock(async () => {
      if (!this.privateAuthentication)
        this.pauseRecordingAfterPrivateAuthentication = false;
      this.tabs.reconcileActivePage();
      if (toolCall.name !== 'capture') this.tabs.beginAction();
      // Write-ahead intent is fsynced before any potentially mutating
      // browser command. The journal holds IDs and allowlisted tool names
      // only, never URL, text input, locator, cookie or model content.
      const mutatingToolNames = new Set([
        'navigate',
        'click',
        'type_text',
        'select_option',
        'press',
        'scroll',
      ]);
      const mutating = mutatingToolNames.has(toolCall.name);
      const attemptId = randomUUID();
      if (mutating)
        await this.writeActionAudit({
          attemptId,
          tool: toolCall.name,
          phase: 'intent',
        });
      const combinedController = new AbortController();
      const sessionSignal = this.abortController.signal;
      const callerSignal = options?.signal;
      const sessionAborted = () =>
        combinedController.abort(sessionSignal.reason);
      const callerAborted = () =>
        combinedController.abort(callerSignal?.reason);
      if (sessionSignal.aborted) sessionAborted();
      else
        sessionSignal.addEventListener('abort', sessionAborted, { once: true });
      if (callerSignal?.aborted) callerAborted();
      else
        callerSignal?.addEventListener('abort', callerAborted, { once: true });
      let writeUnconfirmed = false;
      let writeDispatched = false;
      let evidenceWatchUnavailable = false;
      const onWriteEvidence = options?.onWritePhase
        ? options.onWriteEvidence
        : undefined;
      // Subscribed before the first driver command. A watch that cannot start
      // gives no evidence, so the caller keeps its conservative settlement.
      this.pendingActionPollRequestsByPage.clear();
      this.toolExecutionInProgress = true;
      const evidenceWatch =
        onWriteEvidence && !combinedController.signal.aborted
          ? await watchWriteEvidence(
              this.evidencePage(toolCall),
              () => this.socketFramesSent,
            ).catch(() => {
              evidenceWatchUnavailable = true;
              return undefined;
            })
          : undefined;
      try {
        await this.rememberCurrentSessionStorage();
        const onWritePhase = options?.onWritePhase;
        const { result: rawResult, snapshot } = await this.executor.execute(
          toolCall,
          {
            page: this.page,
            pageId: this.activePageId,
            getPage: (id: string) => this.tabs.getPageById(id),
            stateVersion: this.stateVersion,
            currentSnapshot: this.currentSnapshot,
            policy: this.policy,
            recorder: this.recorder,
            waiter: this.waiter,
            signal: combinedController.signal,
            captureScreenshot: async (page) =>
              this.captureScreenshotSafely(page),
            collectOpenPages: (opts) =>
              this.tabs.collectOpenPages({
                ...opts,
                signal: combinedController.signal,
              }),
            switchPage: (pageId, opts) => this.tabs.switchPage(pageId, opts),
            reconcileActivePage: () => this.tabs.reconcileActivePage(),
            restoreActivePage: (pageId) => this.tabs.restoreActivePage(pageId),
            privateAuthentication: this.privateAuthentication,
            getIdlePollingSignatures: () => this.idlePollingSignatures,
            onWritePhase: onWritePhase
              ? (phase) => {
                  if (phase === 'dispatching') writeDispatched = true;
                  if (phase === 'unconfirmed') writeUnconfirmed = true;
                  onWritePhase(phase);
                }
              : undefined,
          },
        );
        const preDispatchVersionConflict =
          isPreDispatchVersionConflict(rawResult);
        const pressNoEffectHint = getPressNoEffectHint(rawResult);
        const result = rawResult;
        // Authentication may rotate its token during this action. Harvest it
        // before exposing the executor-produced snapshot and diagnostics.
        await this.rememberCurrentSessionStorage();
        this.currentSnapshot = snapshot;
        const evidence = await evidenceWatch?.finish();
        if (evidenceWatchUnavailable && writeDispatched) {
          writeUnconfirmed = true;
          options?.onWritePhase?.('unconfirmed');
        }
        if (evidence && !combinedController.signal.aborted) {
          if (evidence.outcomeUnknown) {
            writeUnconfirmed = true;
            onWritePhase?.('unconfirmed');
          }
          if (result.status === 'succeeded') {
            onWriteEvidence?.(evidence);
          }
        }
        // The task continues in its login browser. Known auth values remain
        // private even if the application echoes them on a later page.
        if (result.data === (snapshot as unknown as ToolResult['data'])) {
          result.data = this.redactAuthenticationSnapshot(
            snapshot,
          ) as unknown as ToolResult['data'];
        } else if (
          result.data &&
          typeof result.data === 'object' &&
          !Array.isArray(result.data) &&
          result.data['snapshot'] ===
            (snapshot as unknown as ToolResult['data'])
        ) {
          result.data = {
            ...result.data,
            snapshot: this.redactAuthenticationSnapshot(
              snapshot,
            ) as unknown as ToolResult['data'],
          };
        }
        result.data = this.redactRrwebValue(result.data) as ToolResult['data'];
        if (preDispatchVersionConflict) {
          markPreDispatchVersionConflict(result);
        }
        if (pressNoEffectHint) {
          markPressNoEffectHint(result, {
            ...pressNoEffectHint,
            ...(pressNoEffectHint.searchButtonName !== undefined
              ? {
                  searchButtonName: this.recorder.redactAuthenticationText(
                    pressNoEffectHint.searchButtonName,
                  ),
                }
              : {}),
            message: this.recorder.redactAuthenticationText(
              pressNoEffectHint.message,
            ),
          });
        }
        this.stateVersion = snapshot.stateVersion;
        if (mutating)
          await this.writeActionAudit({
            attemptId,
            tool: toolCall.name,
            phase: 'settlement',
            // Keep this recovery signal out of the compatibility result.
            outcome: writeUnconfirmed ? 'unknown' : result.status,
            reasonCode: writeUnconfirmed
              ? 'ACTION_OUTCOME_UNKNOWN'
              : result.reasonCode,
            actionId: result.actionId,
          });
        return result;
      } finally {
        await evidenceWatch?.finish().catch(() => undefined);
        sessionSignal.removeEventListener('abort', sessionAborted);
        callerSignal?.removeEventListener('abort', callerAborted);
        this.toolExecutionInProgress = false;
        this.pendingActionPollRequestsByPage.clear();
      }
    });
  }

  /** The page a targeted tool acts on; the active page otherwise. */
  private evidencePage(toolCall: ToolCall): Page {
    const args = toolCall.args as { target?: { pageId?: unknown } } | undefined;
    const pageId = args?.target?.pageId;
    return (
      (typeof pageId === 'string' && this.tabs.getPageById(pageId)) || this.page
    );
  }

  public async resolveRegressionLocator(
    locator: Locator,
    signal?: AbortSignal,
  ): Promise<NodeTarget> {
    // Worker must observe through the budgeted port immediately before resolving.
    // Keep that snapshot identity so the grant can verify persisted ownership.
    const snapshot = await this.getSnapshot();
    return resolveRegressionLocator(this.page, locator, snapshot, signal);
  }
  public async resolveCachedRegressionLocator(
    locator: Locator,
    candidate: NodeTarget,
    signal?: AbortSignal,
  ): Promise<NodeTarget | null> {
    const snapshot = await this.getSnapshot();
    return resolveCachedRegressionLocator(
      this.page,
      locator,
      candidate,
      snapshot,
      signal,
    );
  }
  public async getSnapshot(options?: {
    forceFresh?: boolean;
  }): Promise<BrowserSnapshot> {
    return this.withSessionLock(async () => {
      const assertBrowserAndPageLive = (checkPage: boolean): void => {
        if (this.isClosed) {
          throw new AuthStateError('BROWSER_UNAVAILABLE');
        }
        const ctx = this.context as
          { browser?: () => Browser | null } | null | undefined;
        if (typeof ctx?.browser === 'function') {
          let browser: Browser | null | undefined;
          try {
            browser = ctx.browser();
          } catch {
            throw new AuthStateError('BROWSER_UNAVAILABLE');
          }
          if (browser && !isBrowserLive(browser)) {
            throw new AuthStateError('BROWSER_UNAVAILABLE');
          }
        }
        if (checkPage) {
          let pageClosed: boolean;
          try {
            pageClosed =
              typeof this.page?.isClosed === 'function' && this.page.isClosed();
          } catch {
            pageClosed = true;
          }
          if (pageClosed) {
            throw new AuthStateError('BROWSER_UNAVAILABLE');
          }
        }
      };
      assertBrowserAndPageLive(false);
      await this.rememberCurrentSessionStorage();
      this.tabs.reconcileActivePage();
      assertBrowserAndPageLive(true);
      if (
        !this.privateAuthentication &&
        !this.policy.checkActivePageOrigin(safePageUrl(this.page)).allowed
      ) {
        clearTrackedMainDocumentStatus(this.page);
        const summarySnapshot = await buildOriginSummarySnapshot(this.page, {
          pageId: this.activePageId,
          stateVersion: ++this.stateVersion,
          collectOpenPages: (opts) =>
            this.tabs.collectOpenPages({
              ...opts,
              includeOpenedByAction: false,
            }),
        });
        this.currentSnapshot = summarySnapshot;
        return this.redactAuthenticationSnapshot(summarySnapshot);
      }
      if (
        !this.currentSnapshot ||
        options?.forceFresh ||
        !this.tabs.isPageAlive(this.currentSnapshot.pageId) ||
        this.currentSnapshot.pageId !== this.activePageId
      ) {
        const sameDocFallback = resolveFallbackMainDocumentStatus(
          this.page,
          this.currentSnapshot,
          this.activePageId,
        );
        let freshSnapshot: BrowserSnapshot;
        try {
          freshSnapshot = await captureBrowserSnapshot(this.page, {
            pageId: this.activePageId,
            stateVersion: ++this.stateVersion,
            recorder: this.recorder,
            collectOpenPages: (opts) =>
              this.tabs.collectOpenPages({
                ...opts,
                includeOpenedByAction: false,
              }),
            ...(sameDocFallback !== undefined
              ? { lastResponseStatus: sameDocFallback }
              : {}),
          });
        } catch (error) {
          assertBrowserAndPageLive(true);
          if (isBrowserDisconnectError(error)) {
            throw new AuthStateError('BROWSER_UNAVAILABLE');
          }
          throw error;
        }
        assertBrowserAndPageLive(true);
        if (!this.privateAuthentication) {
          const liveUrl = safePageUrl(this.page);
          const liveAllowed =
            this.policy.checkActivePageOrigin(liveUrl).allowed;
          const snapAllowed = this.policy.checkActivePageOrigin(
            freshSnapshot.displayUrl,
          ).allowed;
          if (!liveAllowed || !snapAllowed) {
            clearTrackedMainDocumentStatus(this.page);
            const summarySnapshot = await buildOriginSummarySnapshot(
              this.page,
              {
                pageId: this.activePageId,
                stateVersion: ++this.stateVersion,
                collectOpenPages: (opts) =>
                  this.tabs.collectOpenPages({
                    ...opts,
                    includeOpenedByAction: false,
                  }),
                rawUrl: !liveAllowed ? liveUrl : freshSnapshot.displayUrl,
              },
            );
            this.currentSnapshot = summarySnapshot;
            return this.redactAuthenticationSnapshot(summarySnapshot);
          }
        }
        this.currentSnapshot = freshSnapshot;
        await this.rememberCurrentSessionStorage();
      }
      return this.redactAuthenticationSnapshot(this.currentSnapshot);
    });
  }

  /** Trusted Worker lifecycle only; not a model/browser tool. */
  public beginPrivateAuthentication(): void {
    if (this.taskDataReleased) return;
    this.privateAuthentication = true;
    this.clearIdlePollingState();
    this.recorder.beginPrivateAuthentication();
    this.replayAssets?.clear();
    this.resetRrwebState();
    this.recordingStartedAt = null;
    this.recordingEndedAt = null;
  }

  public endPrivateAuthentication(): void {
    this.privateAuthentication = false;
    this.clearIdlePollingState();
    this.pauseRecordingAfterPrivateAuthentication = true;
    this.dropRrwebThroughTimestamp = Date.now();
    this.currentSnapshot = null;
    this.recorder.endPrivateAuthentication();
  }

  public rememberAuthenticationValue(value: string): void {
    if (
      !this.taskDataReleased &&
      value &&
      !this.nonSessionAuthenticationValues.has(value)
    ) {
      this.nonSessionAuthenticationValues.add(value);
      this.refreshAuthenticationValues();
    }
  }

  public rememberSessionStorageValues(
    origin: string,
    values: readonly { name: string; value: string }[],
  ): void {
    if (this.taskDataReleased) return;
    let changed = false;
    for (const item of values) {
      if (this.registerSessionStorageValue(origin, item.name, item.value, true))
        changed = true;
    }
    if (changed) this.refreshAuthenticationValues();
  }

  public trackedSessionStorageNames(origin: string): string[] {
    return this.sessionStorageKeys(origin);
  }

  public noteSessionStorageMutation(
    origin: string,
    name: string,
    value: string,
  ): boolean {
    if (this.taskDataReleased) return false;
    const alreadyTracked = this.sessionStorageKeysByOrigin
      .get(origin)
      ?.has(name);
    if (!this.privateAuthentication && !alreadyTracked) return false;
    this.registerSessionStorageValue(origin, name, value);
    return true;
  }

  private redactAuthenticationSnapshot(
    snapshot: BrowserSnapshot,
  ): BrowserSnapshot {
    const text = (value: string) =>
      this.recorder.redactAuthenticationText(value);
    const dialogText = (value: string) => sanitizeText(text(value));
    const dialogTextFields = (value: unknown): unknown => {
      if (typeof value === 'string') return dialogText(value);
      if (Array.isArray(value)) return value.map(dialogTextFields);
      if (value && typeof value === 'object')
        return Object.fromEntries(
          Object.entries(value).map(([key, child]) => [
            key,
            dialogTextFields(child),
          ]),
        );
      return value;
    };
    const redactedSnapshot: BrowserSnapshot = {
      ...snapshot,
      displayUrl: text(snapshot.displayUrl),
      title: text(snapshot.title),
      nodes: snapshot.nodes.map((node) => ({
        ...scrubSnapshotNodeCaptions(node, text),
        role: text(node.role),
        // A control's current content is redacted like any other visible text:
        // after an in-place sign-in the account box already holds the saved
        // account, and the model must never read it back. Its placeholder hint
        // can carry the same account.
        ...(node.value !== undefined ? { value: text(node.value) } : {}),
        ...(node.placeholder !== undefined
          ? { placeholder: text(node.placeholder) }
          : {}),
      })),
      consoleSummary: snapshot.consoleSummary.map(text),
      networkSummary: snapshot.networkSummary.map((entry) => ({
        ...entry,
        url: text(entry.url),
        summary: text(entry.summary ?? ''),
      })),
      ...(snapshot.downloads !== undefined
        ? {
            downloads: snapshot.downloads.map((download) => ({
              ...download,
              suggestedFilename: text(download.suggestedFilename),
              // Re-sanitizing re-encodes the marker; keep it readable.
              url: sanitizeUrl(text(download.url)).replace(
                /%5Bredacted%5D/gi,
                '[redacted]',
              ),
              ...(download.failureReason !== null
                ? { failureReason: dialogText(download.failureReason) }
                : {}),
              ...(download.contentSummary !== undefined
                ? {
                    contentSummary: dialogText(download.contentSummary).slice(
                      0,
                      6000,
                    ),
                  }
                : {}),
            })),
          }
        : {}),
      ...(snapshot.dialogs !== undefined
        ? {
            // A second pass must also cover dialog text (including any future
            // prompt/default-value fields) added after the first capture pass.
            dialogs: snapshot.dialogs.map(
              (dialog) =>
                dialogTextFields(dialog) as NonNullable<
                  BrowserSnapshot['dialogs']
                >[number],
            ),
          }
        : {}),
      ...(snapshot.openPages !== undefined
        ? {
            openPages: snapshot.openPages.map((entry) => ({
              ...entry,
              displayUrl: text(entry.displayUrl),
              title: entry.switchable ? sanitizeText(text(entry.title)) : '',
            })),
          }
        : {}),
    };
    return redactedSnapshot;
  }

  public async captureScreenshot(options?: {
    fullPage?: boolean;
  }): Promise<Artifact> {
    return this.withSessionLock(() =>
      this.captureScreenshotSafely(this.page, options),
    );
  }

  private logCaptureFailed(details: {
    stage: 'hide_untrusted_frame' | 'mask_frame' | 'capture';
    fullPage: boolean;
    frameCount: number;
    browserGone: boolean;
  }): void {
    console.warn(
      JSON.stringify({
        event: 'browser.capture.failed',
        stage: details.stage,
        fullPage: details.fullPage,
        frameCount: details.frameCount,
        browserGone: details.browserGone,
      }),
    );
  }

  private async captureScreenshotBounded(
    page: Page,
    options?: {
      fullPage?: boolean;
      redaction?: 'applied' | 'not_needed';
      logFailure?: boolean;
    },
  ): Promise<Artifact> {
    const capture = this.recorder.captureScreenshot(page, {
      ...(options?.fullPage !== undefined
        ? { fullPage: options.fullPage }
        : {}),
      ...(options?.redaction !== undefined
        ? { redaction: options.redaction }
        : {}),
      timeout: Math.max(1, SCREENSHOT_CAPTURE_TIMEOUT_MS - 500),
    });
    try {
      return await withBoundedTimeout(capture, SCREENSHOT_CAPTURE_TIMEOUT_MS);
    } catch {
      void capture
        .then((artifact) => this.recorder.discardScreenshotArtifact(artifact))
        .catch(() => {});
      const browser =
        typeof this.context.browser === 'function'
          ? this.context.browser()
          : null;
      const browserGone = Boolean(browser && !isBrowserLive(browser));
      if (browserGone || isPageClosed(page))
        throw new Error(STABLE_REASON_CODES.BROWSER_UNAVAILABLE);
      if (options?.logFailure !== false) {
        let frameCount = 1;
        try {
          if (typeof page.frames === 'function') {
            frameCount = page.frames().length;
          }
        } catch {
          frameCount = 1;
        }
        this.logCaptureFailed({
          stage: 'capture',
          fullPage: options?.fullPage ?? true,
          frameCount,
          browserGone,
        });
      }
      // Driver diagnostics may contain page content; callers receive only this code.
      throw new Error(STABLE_REASON_CODES.CAPTURE_FAILED);
    }
  }

  private async captureScreenshotSafely(
    page: Page,
    options?: { fullPage?: boolean },
  ): Promise<Artifact> {
    if (this.isClosed) {
      throw new Error(`BrowserSession '${this.id}' is closed.`);
    }
    this.tabs.reconcileActivePage();
    if (
      !this.privateAuthentication &&
      !this.policy.checkActivePageOrigin(safePageUrl(page)).allowed
    ) {
      throw new AuthStateError(STABLE_REASON_CODES.TARGET_NOT_ALLOWED);
    }
    if (!(await this.rememberCurrentSessionStorage({ page })))
      throw new AuthStateError('BROWSER_UNAVAILABLE');
    const valueVersion = this.sessionStorageValueVersion;
    const verify = async (artifact: Artifact): Promise<Artifact> => {
      if (
        !this.privateAuthentication &&
        !this.policy.checkActivePageOrigin(safePageUrl(page)).allowed
      ) {
        this.recorder.discardScreenshotArtifact(artifact);
        throw new AuthStateError(STABLE_REASON_CODES.TARGET_NOT_ALLOWED);
      }
      const stable = await this.rememberCurrentSessionStorage({ page });
      if (!stable || valueVersion !== this.sessionStorageValueVersion) {
        this.recorder.discardScreenshotArtifact(artifact);
        throw new AuthStateError('BROWSER_UNAVAILABLE');
      }
      return artifact;
    };
    if (!this.sensitiveAuthenticationValues.length) {
      const artifact = await this.captureScreenshotBounded(page, {
        ...options,
        redaction: 'not_needed',
      });
      return verify(artifact);
    }

    const restoreKey = `__localqa_screenshot_restore_${randomUUID()}`;
    const allFrames: Array<Page | Frame> =
      typeof page.frames === 'function' ? page.frames() : [page];
    let mainFrame: Page | Frame = allFrames[0] ?? page;
    if (typeof page.mainFrame === 'function') {
      try {
        mainFrame = page.mainFrame();
      } catch {
        mainFrame = allFrames[0] ?? page;
      }
    }
    const isDetachedChildFrame = (frame: Page | Frame): boolean => {
      if (frame === page || frame === mainFrame) return false;
      try {
        return (
          'isDetached' in frame &&
          typeof frame.isDetached === 'function' &&
          frame.isDetached()
        );
      } catch {
        return true;
      }
    };
    const liveFrames = allFrames.filter(
      (frame) => !isDetachedChildFrame(frame),
    );
    // Masking runs page-world JS with the plaintext values. Only frames of the
    // session's approved origins (and about: frames they own) receive them; a
    // third-party frame is hidden instead, so its script never sees a value.
    const trustedOrigins = new Set(this.screenshotMaskOrigins);
    if (!trustedOrigins.size) {
      try {
        trustedOrigins.add(new URL(page.url()).origin);
      } catch {
        // Nothing is trusted on a page without an origin.
      }
    }
    const parentOf = (frame: Page | Frame): Page | Frame | null =>
      'parentFrame' in frame && typeof frame.parentFrame === 'function'
        ? frame.parentFrame()
        : null;
    const isTrusted = (frame: Page | Frame, depth = 0): boolean => {
      let url: URL;
      try {
        url = new URL(frame.url());
      } catch {
        return false;
      }
      if (url.protocol === 'about:') {
        const parent = parentOf(frame);
        return parent !== null && depth < 16 && isTrusted(parent, depth + 1);
      }
      return (
        (url.protocol === 'http:' || url.protocol === 'https:') &&
        trustedOrigins.has(url.origin)
      );
    };
    const screenshotFrames = liveFrames.filter((frame) => isTrusted(frame));
    const untrustedChildFrames = liveFrames.filter((frame) => {
      if (isTrusted(frame)) return false;
      const parent = parentOf(frame);
      return parent !== null && isTrusted(parent);
    });
    const hiddenFrames: Array<{
      element: ElementHandle;
      visibility: string;
    }> = [];
    const restoreKeys = screenshotFrames.map(
      (_, index) => `${restoreKey}_${index}`,
    );
    let artifact: Artifact;
    let stage: 'hide_untrusted_frame' | 'mask_frame' | 'capture' =
      'hide_untrusted_frame';
    try {
      await Promise.all(
        untrustedChildFrames.map(async (frame) => {
          const element = await withBoundedTimeout(
            (frame as Frame).frameElement(),
            SCREENSHOT_FRAME_TIMEOUT_MS,
          );
          const visibility = await withBoundedTimeout(
            element.evaluate((node) => {
              const host = node as HTMLElement;
              const previous = host.style.visibility;
              host.style.visibility = 'hidden';
              return previous;
            }),
            SCREENSHOT_FRAME_TIMEOUT_MS,
          );
          hiddenFrames.push({ element, visibility });
        }),
      );
      stage = 'mask_frame';
      let maskedFrameCount = 0;
      await Promise.all(
        screenshotFrames.map(async (frame, index) => {
          await withBoundedTimeout(
            frame.evaluate(maskScreenshotFrame, {
              values: [...this.sensitiveAuthenticationValues],
              key: restoreKeys[index]!,
              ttlMs: SCREENSHOT_MASK_TTL_MS,
              maxNodes: SCREENSHOT_MASK_MAX_NODES,
              maxMutationNodes: SCREENSHOT_MASK_MAX_MUTATION_NODES,
            }),
            SCREENSHOT_FRAME_TIMEOUT_MS,
          );
          maskedFrameCount += 1;
        }),
      );
      stage = 'capture';
      const redactionApplied = maskedFrameCount > 0 || hiddenFrames.length > 0;
      artifact = await this.captureScreenshotBounded(page, {
        ...options,
        redaction: redactionApplied ? 'applied' : 'not_needed',
        logFailure: false,
      });
    } catch {
      const browser =
        typeof this.context.browser === 'function'
          ? this.context.browser()
          : null;
      const browserGone = Boolean(browser && !isBrowserLive(browser));
      const code =
        browserGone || isPageClosed(page)
          ? STABLE_REASON_CODES.BROWSER_UNAVAILABLE
          : STABLE_REASON_CODES.CAPTURE_FAILED;
      if (code === STABLE_REASON_CODES.CAPTURE_FAILED) {
        this.logCaptureFailed({
          stage,
          fullPage: options?.fullPage ?? true,
          frameCount: liveFrames.length,
          browserGone,
        });
      }
      throw new Error(code);
    } finally {
      await Promise.all(
        screenshotFrames.map((frame, index) =>
          withBoundedTimeout(
            frame.evaluate(restoreScreenshotFrame, restoreKeys[index]!),
            SCREENSHOT_FRAME_TIMEOUT_MS,
          ).catch(() => {}),
        ),
      );
      await Promise.all(
        hiddenFrames.map(({ element, visibility }) =>
          withBoundedTimeout(
            element.evaluate((node, previous) => {
              (node as HTMLElement).style.visibility = previous;
            }, visibility),
            SCREENSHOT_FRAME_TIMEOUT_MS,
          )
            .catch(() => {})
            .finally(() => element.dispose().catch(() => {})),
        ),
      );
    }
    return verify(artifact);
  }

  public async cancel(reason = 'Action cancelled by caller'): Promise<void> {
    this.abortController.abort(reason);
  }

  private releaseTaskData(): void {
    this.taskDataReleased = true;
    this.resetRrwebState();
    this.recordingStartedAt = null;
    this.recordingEndedAt = null;
    this.recordingError = null;
    this.currentSnapshot = null;
    this.sessionStorageKeysByOrigin.clear();
    this.sessionStorageValuesByOrigin.clear();
    this.sessionStorageHistoryByOrigin.clear();
    this.nonSessionAuthenticationValues.clear();
    this.sensitiveAuthenticationValues.length = 0;
    this.activeAuthValueSet.clear();
    this.authValuesRevision = 0;
    this.screenshotMaskOrigins.clear();
    this.clearIdlePollingState();
    this.sessionStorageValueVersion = 0;
    this.privateAuthentication = false;
    this.dropRrwebThroughTimestamp = 0;
    this.recordingPublicationSynchronized = false;
    this.recordingBarrierFailed = false;
    this.pauseRecordingAfterPrivateAuthentication = false;
    this.toolExecutionInProgress = false;
    this.socketFramesSent = 0;
    this.operationTail = Promise.resolve();
    this.replayAssets?.dispose();
    this.recorder.clearTaskData();
  }

  public async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    // Revoke any in-flight dialog grant without removing the context's
    // default responder while recording and trace are still flushing.
    this.abortController.abort('Browser session is closing');
    try {
      await this.flushRecording();
    } finally {
      try {
        this.stopRrwebRecording();
      } catch {
        // Cleanup must continue if a page has already been torn down.
      }
      try {
        await this.recorder.stopTrace(this.context);
      } catch {
        // Ignore
      }
      try {
        await this.context.close();
      } catch {
        // Ignore
      } finally {
        try {
          this.releaseTaskData();
        } finally {
          const onClosed = this.onClosed;
          this.onClosed = undefined;
          onClosed?.(this);
        }
      }
    }
  }

  public getPage(): Page {
    this.tabs.reconcileActivePage();
    return this.page;
  }

  public async waitForReadableBody(timeoutMs = 5000): Promise<boolean> {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000)
      throw new Error('Invalid bounded body wait');
    if (this.isClosed) return false;
    this.tabs.reconcileActivePage();
    if (
      !this.privateAuthentication &&
      !this.policy.checkActivePageOrigin(safePageUrl(this.page)).allowed
    ) {
      return false;
    }
    try {
      await this.page
        .locator('body')
        .filter({ hasText: /\S/ })
        .waitFor({ state: 'visible', timeout: timeoutMs });
      if (
        !this.privateAuthentication &&
        !this.policy.checkActivePageOrigin(safePageUrl(this.page)).allowed
      ) {
        return false;
      }
      return !this.isClosed;
    } catch {
      // The caller must record a fresh snapshot and produce an unknown result
      // if the page never renders; a timeout is not evidence of success.
      return false;
    }
  }

  public getContext(): BrowserContext {
    return this.context;
  }
}

export interface BrowserHealthStatus {
  status: 'idle' | 'starting' | 'connected' | 'disconnected';
  connected: boolean;
  hasBrowser: boolean;
  lastDisconnectedAt: string | null;
}

export interface BrowserManagerOptions {
  launchBrowser?: () => Promise<Browser>;
}

function isBrowserLive(browser: Browser | null | undefined): boolean {
  if (!browser) return false;
  if (typeof browser.isConnected === 'function') {
    try {
      return browser.isConnected();
    } catch {
      return false;
    }
  }
  return true;
}

function isBrowserDisconnectError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /target.*closed|page.*closed|context.*closed|browser.*closed|browser.*disconnected|connection closed|pipe closed|epipe|econnreset|execution context was destroyed/i.test(
    message,
  );
}

/**
 * BrowserManager implements BrowserPort, managing Chromium process and session isolation.
 */
export class BrowserManager implements BrowserPort {
  private browser: Browser | null = null;
  private browserFlight: Promise<Browser> | null = null;
  private lastDisconnectedAt: string | null = null;
  private closing = false;
  private readonly launchBrowserFn: () => Promise<Browser>;
  private readonly sessions = new Map<string, BrowserSessionImpl>();

  constructor(options: BrowserManagerOptions = {}) {
    this.launchBrowserFn =
      options.launchBrowser ?? (() => chromium.launch(chromiumLaunchOptions()));
  }

  public isBrowserConnected(): boolean {
    return isBrowserLive(this.browser);
  }

  public getBrowserHealth(): BrowserHealthStatus {
    if (this.browser) {
      if (isBrowserLive(this.browser)) {
        return {
          status: 'connected',
          connected: true,
          hasBrowser: true,
          lastDisconnectedAt: this.lastDisconnectedAt,
        };
      }
      return {
        status: 'disconnected',
        connected: false,
        hasBrowser: true,
        lastDisconnectedAt: this.lastDisconnectedAt,
      };
    }
    if (this.browserFlight) {
      return {
        status: 'starting',
        connected: false,
        hasBrowser: false,
        lastDisconnectedAt: this.lastDisconnectedAt,
      };
    }
    return {
      status: 'idle',
      connected: false,
      hasBrowser: false,
      lastDisconnectedAt: this.lastDisconnectedAt,
    };
  }

  public resetDisconnectedBrowser(): boolean {
    if (!this.browser || isBrowserLive(this.browser)) {
      return false;
    }
    const dead = this.browser;
    this.browser = null;
    if (!this.closing) {
      this.lastDisconnectedAt ??= new Date().toISOString();
    }
    void dead.close?.().catch(() => {});
    return true;
  }

  private invalidateBrowser(browser: Browser): void {
    if (this.browser === browser) {
      this.browser = null;
      if (!this.closing) {
        this.lastDisconnectedAt = new Date().toISOString();
      }
      void browser.close?.().catch(() => {});
    }
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browser) {
      if (isBrowserLive(this.browser)) return this.browser;
      this.invalidateBrowser(this.browser);
    }
    if (this.closing) {
      throw new Error('BrowserManager is closing');
    }
    // Concurrent agents share one launch, while keeping separate contexts.
    // Without this promise each first caller can launch an untracked process.
    let flight = this.browserFlight;
    if (!flight) {
      const created = this.launchBrowserFn()
        .then((launched) => {
          if (typeof launched.once === 'function') {
            launched.once('disconnected', () => {
              if (this.browser === launched) {
                this.browser = null;
                if (!this.closing) {
                  this.lastDisconnectedAt = new Date().toISOString();
                }
              }
            });
          }
          if (this.closing || !isBrowserLive(launched)) {
            if (!this.closing) {
              this.lastDisconnectedAt = new Date().toISOString();
            }
            void launched.close?.().catch(() => {});
            throw new Error('Browser disconnected during launch');
          }
          this.browser = launched;
          this.lastDisconnectedAt = null;
          return launched;
        })
        .finally(() => {
          if (this.browserFlight === created) this.browserFlight = null;
        });
      this.browserFlight = created;
      flight = created;
    }
    return await flight;
  }

  private async withBrowserRecovery<T>(
    operation: (browser: Browser) => Promise<T>,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      const browser = await this.ensureBrowser();
      try {
        return await operation(browser);
      } catch (error) {
        lastError = error;
        // Discard only a browser that reports itself disconnected. A
        // session-local error that merely reads like one (a page navigating
        // away while auth state is seeded) must never close the Chromium
        // every other task on this worker shares.
        const disconnected = !isBrowserLive(browser);
        if (disconnected) this.invalidateBrowser(browser);
        if (
          (disconnected || isBrowserDisconnectError(error)) &&
          attempt === 0 &&
          !this.closing
        )
          continue;
        throw error;
      }
    }
    throw lastError;
  }

  public async createSession(
    options: BrowserSessionOptions,
  ): Promise<BrowserSession> {
    if (!options?.projectId || !isValidUuid(options.projectId)) {
      throw new Error(
        `BrowserSessionOptions requires a valid UUID 'projectId', got: ${options?.projectId}`,
      );
    }
    if (!options?.runId || !isValidUuid(options.runId)) {
      throw new Error(
        `BrowserSessionOptions requires a valid UUID 'runId', got: ${options?.runId}`,
      );
    }
    if (!options?.taskId || !isValidUuid(options.taskId)) {
      throw new Error(
        `BrowserSessionOptions requires a valid UUID 'taskId', got: ${options?.taskId}`,
      );
    }

    const sessionId = options.sessionId || randomUUID();

    // 1. Task-isolated context: completely fresh, zero state leakage
    const contextOptions: Parameters<Browser['newContext']>[0] = {
      viewport: options.viewport || { width: 1280, height: 720 },
      locale: options.locale || 'zh-CN',
      timezoneId: options.timezoneId || 'Asia/Shanghai',
      // Service workers can bypass Playwright's route interception. Blocking
      // them is required for the trusted auth origin/redirect network gate.
      serviceWorkers: 'block',
    };
    if (options.tlsPolicy === 'allow_self_signed') {
      // Playwright's setting applies to the entire browser context, not to a
      // single hostname. Only relax trust for an isolated HTTPS context whose
      // single approved origin is pinned by the server-frozen environment.
      const origins = options.allowedOrigins ?? [];
      if (
        origins.length !== 1 ||
        !origins[0] ||
        !origins[0].startsWith('https://') ||
        new URL(origins[0]).origin !== origins[0]
      ) {
        throw new Error('Self-signed TLS requires one exact HTTPS origin');
      }
      contextOptions.ignoreHTTPSErrors = true;
    }
    if (options.userAgent) {
      contextOptions.userAgent = options.userAgent;
    }
    return this.withBrowserRecovery((browser) =>
      this.createSessionInBrowser(browser, options, sessionId, contextOptions),
    );
  }

  private async createSessionInBrowser(
    browser: Browser,
    options: BrowserSessionOptions,
    sessionId: string,
    contextOptions: Parameters<Browser['newContext']>[0],
  ): Promise<BrowserSession> {
    const context = await browser.newContext(contextOptions);

    let session: BrowserSessionImpl | null = null;
    let importingAuthState = options.approvedAuthState !== undefined;
    const importingSessionStorageKeys = new Map<string, Set<string>>();
    const importedSessionStorageValues = new Map<string, Map<string, string>>();
    try {
      // Subscribe before any page or auth-state restoration can trigger a dialog.
      const recorder = createSessionRecorder(options);
      recorder.attachDialogListener(context);
      if (
        typeof context.exposeBinding === 'function' &&
        typeof context.addInitScript === 'function'
      ) {
        await installSessionStorageMonitor(context, (origin, name, value) => {
          if (!session) {
            if (!importingAuthState) return false;
            if (!importingSessionStorageKeys.get(origin)?.has(name))
              return false;
            let values = importedSessionStorageValues.get(origin);
            if (!values) {
              values = new Map<string, string>();
              importedSessionStorageValues.set(origin, values);
            }
            values.set(name, value);
            if (value.length >= 8) recorder.rememberAuthenticationValue(value);
            return true;
          }
          return session.noteSessionStorageMutation(origin, name, value);
        });
      }

      // 2. Auth state: ONLY imported if explicitly approved
      if (options.approvedAuthState) {
        recorder.beginPrivateAuthentication();
        const approvedAuthState = validateApprovedAuthState(
          options.approvedAuthState,
          options.allowedOrigins ?? [],
        );
        for (const originEntry of approvedAuthState.origins ?? [])
          importingSessionStorageKeys.set(
            originEntry.origin,
            new Set(
              (originEntry.sessionStorage ?? []).map((item) => item.name),
            ),
          );
        for (const cookie of approvedAuthState.cookies ?? [])
          recorder.rememberAuthenticationValue(cookie.value);
        for (const originEntry of approvedAuthState.origins ?? []) {
          for (const item of originEntry.localStorage)
            recorder.rememberAuthenticationValue(item.value);
        }
        if (approvedAuthState.cookies?.length) {
          await context.addCookies(approvedAuthState.cookies);
        }
        await installApprovedSessionStorage(context, approvedAuthState);
        if (approvedAuthState.origins?.length) {
          for (const originEntry of approvedAuthState.origins) {
            const page = await context.newPage();
            await page
              .goto(originEntry.origin, { waitUntil: 'domcontentloaded' })
              .catch(() => {});
            await page.evaluate((items) => {
              for (const item of items) {
                window.localStorage.setItem(item.name, item.value);
              }
            }, originEntry.localStorage);
            await page.close();
          }
        }
        recorder.endPrivateAuthentication();
        importingAuthState = false;
      }

      // 3. Optional Trace start
      if (options.enableTrace) await recorder.startTrace(context);

      const page = await context.newPage();
      session = new BrowserSessionImpl(
        sessionId,
        options,
        context,
        page,
        randomUUID(),
        recorder,
        (closedSession) => {
          if (this.sessions.get(sessionId) === closedSession)
            this.sessions.delete(sessionId);
        },
      );
      for (const [origin, values] of importedSessionStorageValues)
        session.rememberSessionStorageValues(
          origin,
          [...values].map(([name, value]) => ({ name, value })),
        );
    } catch (error) {
      // No session owns the new context if initialization fails.
      await context.close().catch(() => {});
      throw error;
    }
    if (!session) throw new AuthStateError('BROWSER_UNAVAILABLE');
    const activeSession = session;
    this.sessions.set(sessionId, activeSession);

    if (options.enableRecording) {
      try {
        await context.exposeBinding(
          '__localqa_rrweb_emit',
          (source, batch: unknown) => {
            try {
              if (!activeSession.isPageAllowedForRecording(source.page)) return;
              activeSession.addRrwebEvents(batch);
            } catch (error) {
              activeSession.markRecordingDegraded(
                `rrweb recording failed: ${(error as Error).message || 'unknown error'}`,
              );
            }
          },
        );
        // Both scripts run before any page script, in registration order: the
        // rrweb UMD bundle first, then the recorder that starts on load.
        await context.addInitScript({ content: getRrwebScript() });
        await context.addInitScript({ content: RRWEB_RECORDER_SCRIPT });
      } catch (error) {
        // Missing/broken recording must not make the browser task fail.
        activeSession.markRecordingDegraded(
          `rrweb recording setup failed: ${(error as Error).message || 'unknown error'}`,
        );
      }
    }

    return activeSession;
  }

  public async close(): Promise<void> {
    this.closing = true;
    try {
      await this.browserFlight?.catch(() => {});
      for (const session of this.sessions.values()) {
        await session.close().catch(() => {});
      }
      this.sessions.clear();

      if (this.browser) {
        const current = this.browser;
        this.browser = null;
        await current.close().catch(() => {});
      }
      this.lastDisconnectedAt = null;
    } finally {
      this.closing = false;
    }
  }
}
