import type {
  BrowserContext,
  Page,
  Frame,
  JSHandle,
  ElementHandle,
  Request,
  Response,
} from 'playwright';
import { createHash, randomUUID } from 'node:crypto';
import type {
  BrowserSnapshot,
  NodeTarget,
  OpenPageSummary,
  SnapshotNode,
  SnapshotTable,
} from '@localqa/contracts';
import { validateContract } from '@localqa/contracts';
import { sanitizeUrl, sanitizeText } from './redaction.js';
import type { SessionRecorder } from './recorder.js';
import {
  extractFrameIconHints,
  isNamelessInteractiveControl,
  sanitizeIconHint,
} from './icon-hint.js';

const CAPTION_CREDENTIAL =
  /(?:访问凭证|登录凭证|认证凭证|凭证|凭据|密码|口令|密钥|验证码|令牌|(?<![\w.-])(?:(?:x|proxy)[-_.])?(?:pass(?:word|wd|phrase|code)?|pwd|credentials?|secret|api[-_. ]?key|authorization|auth|cookie|set[-_]cookie|token|otp|csrf|xsrf|(?:one[-_. ]?time|verification)[-_. ]?(?:code|token|password)|(?:access|refresh|client|session|bearer|api|auth|csrf|xsrf|private|id)[-_. ]?(?:token|secret|key|id)))["'”’]?[^\S\r\n]*[:：=＝][^\S\r\n]*/giu;
const CAPTION_QUOTES: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  '`': '`',
  '“': '”',
  '‘': '’',
  '「': '」',
  '『': '』',
  '＂': '＂',
  '＇': '＇',
};

export function scrubCaptionAssignments(value: string): string {
  const labels = new RegExp(CAPTION_CREDENTIAL);
  const marker = '[redacted]';
  let from = 0;
  let clean = '';
  for (let label = labels.exec(value); label; label = labels.exec(value)) {
    const labelEnd = labels.lastIndex;
    const next =
      labelEnd + (/^\s*/u.exec(value.slice(labelEnd))?.[0].length ?? 0);
    const open = value[next] ?? '';
    const close = CAPTION_QUOTES[open];
    const hasMarker = value.startsWith(marker, next);
    const start = close || hasMarker ? next : labelEnd;
    // Never let the older key=value scrub consume just the first word of a
    // smart-quoted credential, or the ordinary prose after the full span.
    clean += sanitizeText(value.slice(from, label.index));
    clean += value.slice(label.index, start);
    if (close) {
      let end = start + 1;
      for (; end < value.length; end++) {
        if (value[end] === '\\') end++;
        else if (value[end] === close) break;
      }
      from = Math.min(value.length, end + 1);
      clean += end < value.length ? `${open}${marker}${close}` : marker;
    } else {
      const line = value.indexOf('\n', start);
      from = hasMarker ? start + marker.length : line < 0 ? value.length : line;
      clean += marker;
    }
    labels.lastIndex = from;
  }
  return clean + sanitizeText(value.slice(from));
}

/** Apply the same caption scrub to text carried outside SnapshotNode. */
function cleanSnapshotCaption(
  value: string,
  max: number,
  redact: (value: string) => string,
): string {
  return Array.from(
    scrubCaptionAssignments(redact(value))
      .replaceAll('\0', '\uFFFD')
      .replace(/[\uD800-\uDFFF]/gu, '\uFFFD'),
  )
    .slice(0, max)
    .join('');
}

/** Apply the same policy at capture, in-place sign-in, and private auth.
 * No caption can bypass remembered-value redaction by using a new field. */
export function scrubSnapshotNodeCaptions(
  node: SnapshotNode,
  redact: (value: string) => string = (value) => value,
  hide = false,
): SnapshotNode {
  const {
    activationLabel,
    activationLabels,
    iconHint: oldIconHint,
    href: oldHref,
    ...rest
  } = node;
  const iconHint = sanitizeIconHint(oldIconHint, (value) =>
    scrubCaptionAssignments(redact(value)),
  );
  if (hide)
    return {
      ...rest,
      name: '•',
      text: '•',
    };
  const href =
    oldHref === undefined
      ? undefined
      : normalizeSameOriginHref(oldHref, { redact });
  const clean = (value: string, max: number) =>
    cleanSnapshotCaption(value, max, redact);
  const primary =
    activationLabel === undefined ? '' : clean(activationLabel, 200).trim();
  const labels = activationLabels
    ? [
        ...new Set(
          activationLabels
            .map((label) => clean(label, 200).trim())
            .filter(Boolean),
        ),
      ].slice(0, 3)
    : [];
  return {
    ...rest,
    ...(iconHint ? { iconHint } : {}),
    ...(href ? { href } : {}),
    name: clean(node.name, 1000),
    text: clean(node.text, 2000),
    ...(primary ? { activationLabel: primary } : {}),
    ...(labels.length ? { activationLabels: labels } : {}),
  };
}

/**
 * Normalizes a link's raw `href` to a redacted same-origin HTTP(S) URL.
 * Rejects empty/fragment-only anchors (`#`, `#section`), pseudo/non-HTTP schemes
 * (`javascript:`, `mailto:`, `tel:`, `data:`, `blob:`, etc.), and cross-origin targets,
 * while stripping credentials/fragments and redacting sensitive query parameters.
 */
export function normalizeSameOriginHref(
  rawHref: string | null | undefined,
  options: {
    baseUrl?: string | null | undefined;
    mainOrigin?: string | null | undefined;
    redact?: ((value: string) => string) | undefined;
  } = {},
): string | undefined {
  if (typeof rawHref !== 'string') return undefined;
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#')) return undefined;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return undefined;
  }
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed) &&
    !/^https?:/iu.test(trimmed)
  ) {
    return undefined;
  }
  let resolved: URL;
  try {
    const base =
      typeof options.baseUrl === 'string' &&
      /^https?:\/\//iu.test(options.baseUrl)
        ? options.baseUrl
        : undefined;
    resolved = base ? new URL(trimmed, base) : new URL(trimmed);
  } catch {
    return undefined;
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    return undefined;
  }
  if (options.mainOrigin !== undefined) {
    if (
      !options.mainOrigin ||
      options.mainOrigin === 'null' ||
      resolved.origin !== options.mainOrigin
    ) {
      return undefined;
    }
  }
  resolved.username = '';
  resolved.password = '';
  resolved.hash = '';
  let cleanUrl: URL;
  try {
    cleanUrl = new URL(sanitizeUrl(resolved.toString()));
  } catch {
    return undefined;
  }
  const redact = options.redact;
  const scrubPart = (value: string) =>
    scrubCaptionAssignments(redact ? redact(value) : value)
      .replaceAll('\0', '\uFFFD')
      .replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  const rawSegments = cleanUrl.pathname.split('/');
  let pathChanged = false;
  const scrubbedSegments = rawSegments.map((segment) => {
    if (!segment) return segment;
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      // Keep raw segment on malformed percent-encoding
    }
    const next = scrubPart(decoded);
    if (next === decoded) return segment;
    pathChanged = true;
    return encodeURIComponent(next);
  });
  if (pathChanged) cleanUrl.pathname = scrubbedSegments.join('/');
  for (const [key, val] of [...cleanUrl.searchParams.entries()]) {
    if (val === '[redacted]') continue;
    const nextVal = scrubPart(val);
    if (nextVal !== val) cleanUrl.searchParams.set(key, nextVal);
  }
  const finalHref = cleanUrl.toString();
  if (!/^https?:\/\//u.test(finalHref) || finalHref.length > 2048) {
    return undefined;
  }
  return finalHref;
}

// Ant's searchable input can have opacity:0; this is the visible click surface.
// Element Plus renders the visible select surface on .el-select__wrapper (>=2.5),
// .el-select-v2__wrapper (virtualized select-v2), .select-trigger (2.0-2.4), or
// .el-select > .el-input (Element UI / legacy), and renders cascader triggers on .el-cascader.
// The resolver uses these only to locate the exact element pinned by a snapshot.
export const ANT_SELECT_TRIGGER =
  '.ant-select .ant-select-selector,.ant-select .ant-select-selection';
export const ELEMENT_PLUS_SELECT_TRIGGER =
  '.el-select .el-select__wrapper,.el-select-v2 .el-select-v2__wrapper,.el-select .select-trigger,.el-select > .el-input,.el-cascader';
export const ELEMENT_PLUS_DROPDOWN_OPTION =
  '.el-select-dropdown__item,.el-select-dropdown__option-item,.ant-select-item-option,.ant-select-dropdown-menu-item,.el-cascader-node';

const snapshotStateDigests = new WeakMap<BrowserSnapshot, string>();
const snapshotPinnedIconButtons = new WeakMap<
  BrowserSnapshot,
  ReadonlySet<string>
>();

/**
 * Process-local hashed semantic state digest captured alongside a snapshot
 * (sort indicators, active pagination, head/tail table rows, expanded state,
 * visible floating poppers). Never serialized into BrowserSnapshot or exposed
 * outside the process; synthetic test snapshots simply return undefined.
 */
export function getSnapshotStateDigest(
  snapshot: BrowserSnapshot | null | undefined,
): string | undefined {
  return snapshot ? snapshotStateDigests.get(snapshot) : undefined;
}

/**
 * True when `(frameId, nodeId)` was emitted by `captureBrowserSnapshot` as a
 * synthetic pure-icon clickable button (e.g., `<div class="suffix-box"><i class="el-icon-search"></i></div>`).
 * Process-local only; never serialized into BrowserSnapshot.
 */
export function snapshotIsPinnedIconButton(
  snapshot: BrowserSnapshot | null | undefined,
  frameId: string | null | undefined,
  nodeId: string | null | undefined,
): boolean {
  if (!snapshot || !nodeId) return false;
  const keys = snapshotPinnedIconButtons.get(snapshot);
  if (!keys) return false;
  return keys.has(`${frameId || 'main'}\u0000${nodeId}`);
}

/**
 * Normalizes an HTTP(S) document URL for same-document status inheritance,
 * stripping credentials and `#hash` fragments while redacting sensitive query values.
 * Non-HTTP URLs (e.g., `about:blank`, `data:`) return `null`.
 */
export function normalizeMainDocumentUrl(rawUrl: string): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(sanitizeUrl(rawUrl));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Returns the HTTP(S) origin (`protocol + host + port`) of `rawUrl`, or `null`
 * for non-HTTP(S) documents (`about:blank`, `chrome-error://`, `data:`, etc.).
 */
export function normalizeMainDocumentOrigin(rawUrl: string): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(sanitizeUrl(rawUrl));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Formats a page URL into a safe origin-only summary string.
 * Never exposes path, query, hash, or userinfo for HTTP(S)/blob URLs.
 */
export function formatOriginSummaryUrl(rawUrl: string): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed || /^about:blank(?:[?#].*)?$/i.test(trimmed)) {
    return 'about:blank';
  }
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === 'http:' || protocol === 'https:') {
      return parsed.origin.slice(0, 8192);
    }
    if (protocol === 'blob:') {
      if (parsed.origin && parsed.origin !== 'null') {
        return parsed.origin.slice(0, 8192);
      }
      return 'blob:';
    }
    if (protocol === 'about:' && parsed.pathname.toLowerCase() === 'blank') {
      return 'about:blank';
    }
    return (protocol || '[non-http]').slice(0, 8192);
  } catch {
    return '[non-http]';
  }
}

export interface OriginSummarySnapshotOptions {
  pageId: string;
  stateVersion: number;
  collectOpenPages?: SnapshotOptions['collectOpenPages'] | undefined;
  /** Optional raw URL override (defaults to safely reading page.url()). */
  rawUrl?: string | undefined;
}

/**
 * Builds a contract-valid BrowserSnapshot carrying ONLY the origin summary
 * for a page outside allowedOrigins. Never reads DOM, title, or page content.
 */
export async function buildOriginSummarySnapshot(
  page: Page | null | undefined,
  options: OriginSummarySnapshotOptions,
): Promise<BrowserSnapshot> {
  let rawUrl = options.rawUrl ?? '';
  if (
    !rawUrl &&
    page &&
    typeof (page as { url?: unknown }).url === 'function'
  ) {
    try {
      rawUrl = page.url() || '';
    } catch {
      rawUrl = '';
    }
  }
  let viewport = { width: 1280, height: 720 };
  if (
    page &&
    typeof (page as { viewportSize?: unknown }).viewportSize === 'function'
  ) {
    try {
      viewport = page.viewportSize() || viewport;
    } catch {
      // Keep default viewport when page/browser is unavailable.
    }
  }
  const openPages = options.collectOpenPages
    ? await options
        .collectOpenPages({ skipWait: true, activeTitle: '' })
        .catch(() => undefined)
    : undefined;
  const snapshot: BrowserSnapshot = {
    snapshotId: randomUUID(),
    pageId: options.pageId,
    frameIds: ['main'],
    displayUrl: formatOriginSummaryUrl(rawUrl),
    title: '',
    responseStatus: null,
    capturedAt: new Date().toISOString(),
    stateVersion: options.stateVersion,
    viewport: {
      width: Math.max(100, Math.min(10000, viewport.width)),
      height: Math.max(100, Math.min(10000, viewport.height)),
    },
    nodes: [],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    ...(openPages && openPages.length >= 2
      ? { openPages: openPages.slice(0, 20) }
      : {}),
    redacted: true,
  };
  const validation = validateContract('BrowserSnapshot', snapshot);
  if (!validation.success) {
    const errorDetails = validation.errors
      .map((e) => `${e.instancePath} ${e.message}`)
      .join(', ');
    throw new Error(
      `Generated origin summary BrowserSnapshot violated contract schema: ${errorDetails}`,
    );
  }
  return snapshot;
}

interface MainDocumentStatus {
  status: number;
  origin: string;
  normalizedUrl: string;
}

interface MainDocumentTrackState {
  generation: number;
  /** The document the main frame shows now; null when unknown. */
  status: number | null;
  origin: string | null;
  normalizedUrl: string | null;
  /** Set when the shown document's status is unknown on purpose (failed
   * goto, non-HTTP document, cross-origin move without a response). */
  invalidated: boolean;
  /** A main-frame navigation in flight. Its response only becomes the
   * document status when the main frame commits its URL: a download, a
   * 204/205 answer or an aborted request commits nothing, so the shown
   * document keeps its status. */
  pending: { request: object; response: MainDocumentStatus | null } | null;
  /** Navigation request that committed the current main document, if known. */
  committedRequest: object | null;
}

const pageMainDocumentStates = new WeakMap<object, MainDocumentTrackState>();
const mainDocumentStateWaiters = new WeakMap<object, Set<() => void>>();
const seenNavigationRequests = new WeakSet<object>();
const handledNavigationRequests = new WeakSet<object>();
const handledNavigationResponses = new WeakSet<object>();
const handledFailedNavigationRequests = new WeakSet<object>();
const trackedResponsePages = new WeakSet<object>();
const pageRequestObservers = new WeakMap<object, Set<(req: Request) => void>>();
const trackedResponseContexts = new WeakSet<object>();
const MAX_DEFERRED_NAV_RESPONSES = 50;
const deferredNavResponses = new WeakMap<
  object,
  Array<{ req: Request; res: Response }>
>();

function notifyMainDocumentStateWaiters(page: object): void {
  const waiters = mainDocumentStateWaiters.get(page);
  if (!waiters || waiters.size === 0) return;
  for (const notify of [...waiters]) notify();
}

function isPendingMainDocumentNavigationActive(
  pending: MainDocumentTrackState['pending'],
): boolean {
  if (!pending) return false;
  if (
    pending.response &&
    (pending.response.status === 204 || pending.response.status === 205)
  ) {
    return false;
  }
  return true;
}

function updateMainDocumentState(
  page: object,
  next: Partial<Omit<MainDocumentTrackState, 'generation'>>,
  bump: boolean,
): void {
  const prev = pageMainDocumentStates.get(page);
  pageMainDocumentStates.set(page, {
    generation: (prev?.generation ?? 0) + (bump ? 1 : 0),
    status: prev?.status ?? null,
    origin: prev?.origin ?? null,
    normalizedUrl: prev?.normalizedUrl ?? null,
    invalidated: prev?.invalidated ?? false,
    pending: prev?.pending ?? null,
    committedRequest: prev?.committedRequest ?? null,
    ...next,
  });
  notifyMainDocumentStateWaiters(page);
}

/**
 * Explicitly invalidates the tracked main-document HTTP status for `page`
 * (e.g. when a navigation throws, or lands on a non-HTTP/cross-origin URL).
 */
export function clearTrackedMainDocumentStatus(page: Page): void {
  if (!page || typeof page !== 'object') return;
  updateMainDocumentState(
    page,
    {
      status: null,
      origin: null,
      normalizedUrl: null,
      invalidated: true,
      pending: null,
      committedRequest: null,
    },
    true,
  );
}

/**
 * Records a known main-document HTTP status for `page` at `rawUrl`.
 * Non-HTTP URLs invalidate tracked status instead of caching it.
 */
export function recordTrackedMainDocumentStatus(
  page: Page,
  rawUrl: string,
  status: number,
): void {
  if (!page || typeof page !== 'object') return;
  const normalizedUrl = normalizeMainDocumentUrl(rawUrl);
  const origin = normalizeMainDocumentOrigin(rawUrl);
  if (!normalizedUrl || !origin) {
    clearTrackedMainDocumentStatus(page);
    return;
  }
  updateMainDocumentState(
    page,
    { status, origin, normalizedUrl, invalidated: false },
    true,
  );
}

/**
 * Monotonic generation counter for main-document status transitions on `page`.
 * Incremented when a main-frame navigation starts, when a new document
 * commits, and on explicit records and clears; unchanged across same-document
 * SPA `history.pushState`/`replaceState`/`#hash` transitions.
 */
export function getTrackedMainDocumentGeneration(page: Page): number {
  if (!page || typeof page !== 'object') return 0;
  return pageMainDocumentStates.get(page)?.generation ?? 0;
}

/**
 * True while a main-frame navigation that can commit a new document is still
 * in flight (between `request` and `framenavigated` / `requestfailed`).
 * 204/205 answers commit no document and are not treated as pending.
 */
export function hasPendingMainDocumentNavigation(page: Page): boolean {
  if (!page || typeof page !== 'object') return false;
  return isPendingMainDocumentNavigationActive(
    pageMainDocumentStates.get(page)?.pending ?? null,
  );
}

/**
 * False when a newer main-frame navigation has already committed a different
 * request on `page` than the response returned by `page.goto()`.
 */
export function isTrackedMainDocumentResponseCurrent(
  page: Page,
  response: Response | null | undefined,
): boolean {
  if (
    !page ||
    typeof page !== 'object' ||
    !response ||
    typeof (response as { request?: unknown }).request !== 'function'
  ) {
    return true;
  }
  const committed = pageMainDocumentStates.get(page)?.committedRequest ?? null;
  if (!committed) return true;
  try {
    return committed === response.request();
  } catch {
    return true;
  }
}

/**
 * Waits until `predicate()` becomes true as tracked main-document transitions
 * arrive on `page`, or until `timeoutMs` elapses, `signal` aborts, or `page`
 * closes. Uses the existing main-document tracker notifications so listeners
 * are never leaked.
 */
export async function waitForMainDocumentState(
  page: Page,
  predicate: () => boolean,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!page || typeof page !== 'object') return predicate();
  if (predicate()) return true;
  if (signal?.aborted || timeoutMs <= 0) return false;
  try {
    if (
      typeof (page as { isClosed?: unknown }).isClosed === 'function' &&
      page.isClosed()
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let waiters = mainDocumentStateWaiters.get(page);
    if (!waiters) {
      waiters = new Set();
      mainDocumentStateWaiters.set(page, waiters);
    }
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      waiters?.delete(check);
      if (waiters && waiters.size === 0) mainDocumentStateWaiters.delete(page);
      signal?.removeEventListener('abort', onAbort);
      if (typeof (page as { off?: unknown }).off === 'function') {
        try {
          page.off('close', onClose);
        } catch {
          // Ignore mock pages without EventEmitter off()
        }
      }
      resolve(result);
    };
    const check = () => {
      if (predicate()) finish(true);
    };
    const onAbort = () => finish(false);
    const onClose = () => finish(false);
    const timer = setTimeout(() => finish(predicate()), timeoutMs);
    waiters.add(check);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (typeof (page as { on?: unknown }).on === 'function') {
      try {
        page.on('close', onClose);
      } catch {
        // Ignore minimal mock pages without EventEmitter on()
      }
    }
    check();
  });
}

/**
 * True when the tracker explicitly invalidated main-document status on `page`
 * (e.g. `goto` error, non-HTTP URL, cross-origin jump without a response).
 * Callers must not resurrect a stale `currentSnapshot.responseStatus` when true.
 */
export function isTrackedMainDocumentStatusInvalidated(page: Page): boolean {
  if (!page || typeof page !== 'object') return false;
  return pageMainDocumentStates.get(page)?.invalidated === true;
}

function handleMainDocumentRequest(page: Page, req: Request): void {
  if (handledNavigationRequests.has(req)) return;
  handledNavigationRequests.add(req);
  seenNavigationRequests.add(req);
  updateMainDocumentState(
    page,
    { pending: { request: req, response: null } },
    true,
  );
}

function handleMainDocumentResponse(
  page: Page,
  req: Request,
  res: Response,
): void {
  if (handledNavigationResponses.has(res)) return;
  handledNavigationResponses.add(res);
  const prev = pageMainDocumentStates.get(page);
  // A response for a superseded request never describes the document
  // that will commit. One whose request we did not see (listener
  // attached late) or whose navigation was given up on (pending
  // cleared) may still commit.
  if (
    prev?.pending &&
    prev.pending.request !== req &&
    seenNavigationRequests.has(req)
  )
    return;
  const normalizedUrl = normalizeMainDocumentUrl(res.url());
  const origin = normalizeMainDocumentOrigin(res.url());
  updateMainDocumentState(
    page,
    {
      pending: {
        request: req,
        response:
          normalizedUrl && origin
            ? { status: res.status(), origin, normalizedUrl }
            : null,
      },
    },
    false,
  );
}

function handleMainDocumentRequestFailed(page: Page, req: Request): void {
  if (handledFailedNavigationRequests.has(req)) return;
  handledFailedNavigationRequests.add(req);
  // The navigation commits nothing (a download, an aborted request).
  // When Chromium shows an error page instead, framenavigated to
  // chrome-error:// clears the status.
  if (pageMainDocumentStates.get(page)?.pending?.request === req)
    updateMainDocumentState(page, { pending: null }, false);
}

function getPageContext(page: Page): BrowserContext | null {
  if (typeof (page as { context?: unknown }).context !== 'function') {
    return null;
  }
  try {
    return page.context() ?? null;
  } catch {
    return null;
  }
}

function isSnapshotPageOrBrowserGone(page: Page): boolean {
  if (typeof (page as { isClosed?: unknown }).isClosed === 'function') {
    try {
      if (page.isClosed()) return true;
    } catch {
      return true;
    }
  }
  if (typeof (page as { context?: unknown }).context === 'function') {
    try {
      const context = page.context();
      if (
        context &&
        typeof (context as { browser?: unknown }).browser === 'function'
      ) {
        const browser = context.browser();
        if (
          browser &&
          typeof (browser as { isConnected?: unknown }).isConnected ===
            'function' &&
          !browser.isConnected()
        ) {
          return true;
        }
      }
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Resolves any navigation responses queued before a popup's initial frame was
 * created. Every entry is bound strictly by real `res.frame().page()` identity
 * (zero URL guessing, zero cross-tab contamination).
 */
export function flushDeferredContextMainDocumentResponses(
  context: BrowserContext | null | undefined,
): void {
  if (!context || typeof context !== 'object') return;
  const queue = deferredNavResponses.get(context);
  if (!queue || queue.length === 0) return;
  const remaining: Array<{ req: Request; res: Response }> = [];
  for (const entry of queue) {
    let frame: Frame;
    try {
      frame = entry.res.frame();
    } catch {
      // Frame still not created yet (e.g. another popup in flight).
      remaining.push(entry);
      continue;
    }
    try {
      const page =
        typeof (frame as { page?: unknown })?.page === 'function'
          ? frame.page()
          : null;
      if (page && frame === page.mainFrame()) {
        handleMainDocumentResponse(page, entry.req, entry.res);
      }
    } catch {
      // Ignore detached frames or closed pages; drop the resolved entry.
    }
  }
  if (remaining.length > 0) deferredNavResponses.set(context, remaining);
  else deferredNavResponses.delete(context);
}

function promotePendingMainDocumentStatus(page: Page, rawUrl?: string): void {
  const cached = pageMainDocumentStates.get(page);
  if (!cached || cached.status !== null || cached.invalidated) return;
  const pendingResponse = cached.pending?.response;
  if (
    !pendingResponse ||
    pendingResponse.status === 204 ||
    pendingResponse.status === 205
  ) {
    return;
  }
  let currentUrl: string;
  if (typeof rawUrl === 'string') {
    currentUrl = rawUrl;
  } else if (typeof (page as { url?: unknown }).url === 'function') {
    try {
      currentUrl = page.url();
    } catch {
      return;
    }
  } else {
    return;
  }
  const normalizedCurrent = normalizeMainDocumentUrl(currentUrl);
  if (
    normalizedCurrent &&
    normalizedCurrent === pendingResponse.normalizedUrl
  ) {
    updateMainDocumentState(
      page,
      {
        ...pendingResponse,
        invalidated: false,
        pending: null,
        committedRequest: cached.pending?.request ?? null,
      },
      true,
    );
  }
}

/**
 * Tracks main-frame HTTP navigation responses at BrowserContext scope so newly
 * opened popups capture their very first main-document HTTP status even when
 * headers arrive before `context.on('page')` attaches page listeners (or before
 * Playwright creates the popup's initial Frame).
 * Strictly isolated per `Page` via `frame.page()` and deduplicated with
 * `trackPageMainDocumentResponses`. Intentionally subscribes only to `response`
 * (never `request`/`requestfailed`) so write-lifecycle context listener counts
 * stay clean.
 */
export function trackContextMainDocumentResponses(
  context: BrowserContext,
): void {
  if (
    !context ||
    typeof (context as { on?: unknown }).on !== 'function' ||
    trackedResponseContexts.has(context)
  ) {
    return;
  }
  trackedResponseContexts.add(context);
  context.on('response', (res) => {
    try {
      const req = res.request();
      if (!req.isNavigationRequest()) return;
      let frame: Frame;
      try {
        frame = res.frame();
      } catch {
        // Playwright throws when the initial response of a window.open popup
        // arrives before its main frame exists; defer until page attaches.
        let queue = deferredNavResponses.get(context);
        if (!queue) {
          queue = [];
          deferredNavResponses.set(context, queue);
        }
        queue.push({ req, res });
        if (queue.length > MAX_DEFERRED_NAV_RESPONSES) {
          queue.splice(0, queue.length - MAX_DEFERRED_NAV_RESPONSES);
        }
        return;
      }
      const page =
        typeof (frame as { page?: unknown })?.page === 'function'
          ? frame.page()
          : null;
      if (page && frame === page.mainFrame()) {
        handleMainDocumentResponse(page, req, res);
      }
    } catch {
      // Ignore detached frames or non-standard mock objects
    }
  });
}

/**
 * Tracks main-frame HTTP document lifecycle on `page` so subsequent
 * non-navigating snapshots (`observe`, `click`, `scroll`, `getSnapshot({ forceFresh: true })`)
 * and same-document History-API SPA transitions (`history.pushState` / `replaceState` / `#hash`)
 * retain the current main-document `responseStatus`.
 *
 * The status changes only when:
 * - the main frame commits a new document (its URL matches the response of
 *   the navigation in flight),
 * - the main frame moves cross-origin without a matching response, or
 * - the main frame moves to a non-HTTP document (`about:blank`, `chrome-error://`, `data:`).
 * A navigation that commits nothing (download, 204/205, aborted or failed
 * request without an error page) leaves the shown document's status as is.
 */
export function trackPageMainDocumentResponses(
  page: Page,
  onRequest?: (req: Request) => void,
): void {
  if (!page || typeof (page as { on?: unknown }).on !== 'function') {
    return;
  }
  if (onRequest) {
    let observers = pageRequestObservers.get(page);
    if (!observers) {
      observers = new Set();
      pageRequestObservers.set(page, observers);
    }
    observers.add(onRequest);
  }
  if (trackedResponsePages.has(page)) {
    return;
  }
  trackedResponsePages.add(page);
  page.on('request', (req) => {
    try {
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        handleMainDocumentRequest(page, req);
      }
    } catch {
      // Ignore detached frames or non-standard mock objects
    }
    const observers = pageRequestObservers.get(page);
    if (observers) {
      for (const observer of observers) {
        try {
          observer(req);
        } catch {
          // Non-blocking: observer errors must never disturb main-document tracking
        }
      }
    }
  });
  page.on('response', (res) => {
    try {
      const req = res.request();
      if (req.isNavigationRequest() && res.frame() === page.mainFrame()) {
        handleMainDocumentResponse(page, req, res);
      }
    } catch {
      // Ignore detached frames or non-standard mock objects
    }
  });
  page.on('requestfailed', (req) => {
    try {
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        handleMainDocumentRequestFailed(page, req);
      }
    } catch {
      // Ignore detached frames or non-standard mock objects
    }
  });
  page.on('framenavigated', (frame) => {
    try {
      if (frame === page.mainFrame()) {
        const frameUrl = frame.url();
        const normalizedUrl = normalizeMainDocumentUrl(frameUrl);
        const origin = normalizeMainDocumentOrigin(frameUrl);
        if (!normalizedUrl || !origin) {
          clearTrackedMainDocumentStatus(page);
          return;
        }
        flushDeferredContextMainDocumentResponses(getPageContext(page));
        const cached = pageMainDocumentStates.get(page);
        const pending = cached?.pending;
        if (pending?.response?.normalizedUrl === normalizedUrl) {
          // The navigation in flight committed its document.
          updateMainDocumentState(
            page,
            {
              ...pending.response,
              invalidated: false,
              pending: null,
              committedRequest: pending.request,
            },
            true,
          );
          return;
        }
        if (
          pending &&
          !pending.response &&
          normalizeMainDocumentUrl(
            (pending.request as { url(): string }).url(),
          ) === normalizedUrl
        ) {
          // A new document committed without an observed response: its
          // status is unknown, never the previous document's.
          updateMainDocumentState(
            page,
            {
              status: null,
              origin,
              normalizedUrl,
              invalidated: true,
              pending: null,
              committedRequest: pending.request,
            },
            true,
          );
          return;
        }
        if (!cached || cached.status === null) return;
        if (cached.origin !== origin) {
          clearTrackedMainDocumentStatus(page);
          return;
        }
        // Same-origin same-document transition (SPA pushState/replaceState/
        // hash/popstate): keep the current document's status.
        updateMainDocumentState(page, { normalizedUrl }, false);
      }
    } catch {
      // Ignore detached frames
    }
  });
  flushDeferredContextMainDocumentResponses(getPageContext(page));
  promotePendingMainDocumentStatus(page);
}

export function getTrackedMainDocumentStatus(
  page: Page,
  rawUrl?: string,
): number | null {
  if (!page || typeof page !== 'object') return null;
  flushDeferredContextMainDocumentResponses(getPageContext(page));
  promotePendingMainDocumentStatus(page, rawUrl);
  const origin = normalizeMainDocumentOrigin(rawUrl ?? page.url());
  if (!origin) return null;
  const cached = pageMainDocumentStates.get(page);
  return cached && cached.status !== null && cached.origin === origin
    ? cached.status
    : null;
}

/**
 * Fallback same-tab/same-origin status inheritance when `page` has no tracked
 * main-document status yet (and was not explicitly invalidated by a new or failed
 * navigation). Never borrows status across tabs (`pageId`) or across origins.
 */
export function resolveFallbackMainDocumentStatus(
  page: Page,
  currentSnapshot: Pick<
    BrowserSnapshot,
    'pageId' | 'displayUrl' | 'responseStatus'
  > | null,
  pageId: string | undefined,
): number | undefined {
  if (
    getTrackedMainDocumentStatus(page) !== null ||
    isTrackedMainDocumentStatusInvalidated(page)
  ) {
    return undefined;
  }
  if (!currentSnapshot || typeof currentSnapshot.responseStatus !== 'number') {
    return undefined;
  }
  // Another tab can show the same URL from a different response (a popup's
  // first response can arrive before its listener): never borrow across pages.
  if (!pageId || currentSnapshot.pageId !== pageId) {
    return undefined;
  }
  const prevOrigin = normalizeMainDocumentOrigin(currentSnapshot.displayUrl);
  const nextOrigin = normalizeMainDocumentOrigin(page.url());
  return prevOrigin !== null && prevOrigin === nextOrigin
    ? currentSnapshot.responseStatus
    : undefined;
}

export interface SnapshotPublication {
  accept(): void;
  discard(): void;
}

export interface SnapshotOptions {
  pageId?: string;
  stateVersion?: number;
  screenshotRef?: string | null;
  recorder?: SessionRecorder;
  lastResponseStatus?: number | null;
  /**
   * Set only when the page was still changing after the action that produced
   * this observation (the settle cap was reached). Absent means stable.
   */
  settled?: boolean | undefined;
  /** Internal notice if the page closed or had to fall back on a title/DOM read. */
  onIncomplete?: () => void;
  /** A write-only recapture can be abandoned while its RPCs are pending.
   * Stage destructive diagnostic drains and witness publication until the
   * bounded caller accepts this exact observation. */
  prepare?: {
    assertActive(): void;
    prepared(publication: SnapshotPublication): void;
  };
  /** Optional provider for live tab summaries when the session has >=2 live pages. */
  collectOpenPages?: (options?: {
    skipWait?: boolean;
    activeTitle?: string | null;
  }) => Promise<OpenPageSummary[] | undefined>;
}

type TargetRegistry = {
  byNodeId: Map<string, Element>;
  checkableSurface: (id: string) => Element | null;
  document: Document;
  url: string;
  positions: Map<string, { owner: Element; slot: number; key: string }>;
};

type DomWitness = {
  frame: Frame;
  handle: JSHandle<{
    changed: () => boolean;
    targetUnchanged: (element: unknown) => boolean;
    /** The button a plain Enter in this control would activate, if unique. */
    enterButton: (element: unknown) => Element | null;
    stop: () => void;
  }>;
  /**
   * Page-side nodeId -> element map from the snapshot extraction. Held only
   * through this handle, so page JS has no global name to reach it by. Used
   * to prove that an action is bound to the very element the snapshot
   * recorded, not to a lookalike a locator rebound to.
   */
  registry?: JSHandle<TargetRegistry>;
};
// Process-local only: never persisted, serialized into model messages or
// exposed to page JS. Old handles invalidate on frame document navigation.
const pageWitnesses = new WeakMap<Page, Map<string, Map<string, DomWitness>>>();
const MAX_SNAPSHOT_WITNESSES_PER_PAGE = 12;

async function disposeWitnesses(witnesses: Map<string, DomWitness>) {
  await Promise.allSettled(
    [...witnesses.values()].map(async ({ handle, registry }) => {
      await handle.evaluate((w) => w.stop()).catch(() => undefined);
      await handle.dispose().catch(() => undefined);
      await registry?.dispose().catch(() => undefined);
    }),
  );
}

// Best-effort release for a speculative write observation or its eviction.
// None of these unbounded RPCs may hold up the action or the next session call.
function discardWitnesses(witnesses: Map<string, DomWitness>) {
  for (const { handle, registry } of witnesses.values()) {
    void handle.evaluate((w) => w.stop()).catch(() => undefined);
    void handle.dispose().catch(() => undefined);
    void registry?.dispose().catch(() => undefined);
  }
}

// Compare private handles in their original execution context. A reload (even
// at the same URL), detached frame or eviction invalidates this proof. Neither
// raw URLs nor form/DOM identifiers are copied into the contract or model input.
export async function sameSnapshotTargetLocation(
  page: Page,
  original: NodeTarget,
  current: NodeTarget,
): Promise<boolean> {
  const frameId = original.frameId ?? 'main';
  if (
    original.pageId !== current.pageId ||
    frameId !== (current.frameId ?? 'main')
  )
    return false;
  const records = pageWitnesses.get(page);
  const previous = records?.get(original.snapshotId);
  const latest = records?.get(current.snapshotId);
  try {
    for (const id of new Set(['main', frameId])) {
      const a = previous?.get(id);
      const b = latest?.get(id);
      if (!a?.registry || !b?.registry || a.frame !== b.frame) return false;
      const same = await b.registry.evaluate(
        (next, { old, from, to, targetFrame }) => {
          if (old.document !== document || next.document !== document)
            return false;
          // The very same connected element is the same control even after a
          // client-side route change; a remount must also keep the URL.
          const sameUrl = old.url === document.URL && next.url === document.URL;
          if (!targetFrame) return true;
          const before = old.byNodeId.get(from);
          const after = next.byNodeId.get(to);
          const left = old.positions.get(from);
          const right = next.positions.get(to);
          if (
            !before ||
            !after?.isConnected ||
            !left ||
            !right ||
            left.key !== right.key
          )
            return false;
          // Never switch to a lookalike revealed while the original is hidden.
          if (left.owner !== right.owner) return false;
          if (before.isConnected) return before === after;
          return (
            sameUrl &&
            (left.slot === right.slot ||
              (from.startsWith('testid_') && from === to))
          );
        },
        {
          old: a.registry,
          from: original.nodeId,
          to: current.nodeId,
          targetFrame: id === frameId,
        },
      );
      if (!same) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function snapshotFrameUnchanged(
  page: Page,
  snapshotId: string,
  frameId: string,
  frame: Frame,
): Promise<boolean> {
  const record = pageWitnesses.get(page)?.get(snapshotId)?.get(frameId);
  if (!record || record.frame !== frame) return false;
  try {
    return !(await record.handle.evaluate((w) => w.changed()));
  } catch {
    // Detached frame, destroyed execution context or disposed observer.
    return false;
  }
}

/**
 * True when the approved element and its own content were left untouched by
 * every DOM change observed since the snapshot, even though the document as a
 * whole changed. Unrelated page churn (title, loading overlays, another
 * field's validation, our own previous action elsewhere) does not invalidate
 * the model's observation of this element, while a remount, replacement or
 * content change still does. A missing/evicted witness fails closed.
 */
export async function snapshotTargetUnchanged(
  page: Page,
  snapshotId: string,
  frameId: string,
  frame: Frame,
  element: ElementHandle<SVGElement | HTMLElement>,
): Promise<boolean> {
  const record = pageWitnesses.get(page)?.get(snapshotId)?.get(frameId);
  if (!record || record.frame !== frame) return false;
  try {
    return await record.handle.evaluate(
      (w, target) => w.targetUnchanged(target),
      element,
    );
  } catch {
    // Detached frame, destroyed execution context or disposed observer.
    return false;
  }
}

/**
 * The exact DOM object the snapshot recorded for this node, or null when this
 * observation has no usable registry (evicted, another document, an older
 * snapshot). The caller owns the returned handle and must dispose it.
 *
 * This is the snapshot's own statement of "which element I meant": a list page
 * with eleven identical 「详情」 buttons cannot be disambiguated by role and
 * name, but the snapshot already pinned one object per node id.
 */
export async function snapshotRegistryElement(
  page: Page,
  snapshotId: string,
  frameId: string,
  frame: Frame,
  nodeId: string,
  pointerSurface = false,
): Promise<ElementHandle<SVGElement | HTMLElement> | null> {
  const record = pageWitnesses.get(page)?.get(snapshotId)?.get(frameId);
  if (!record || record.frame !== frame || !record.registry) return null;
  let handle: JSHandle<unknown>;
  try {
    handle = await record.registry.evaluateHandle(
      pointerSurface
        ? (registry, id) => registry.checkableSurface(id)
        : (registry, id) => registry.byNodeId.get(id) ?? null,
      nodeId,
    );
  } catch {
    return null;
  }
  const element = handle.asElement();
  if (!element) {
    await handle.dispose().catch(() => undefined);
    return null;
  }
  return element as ElementHandle<SVGElement | HTMLElement>;
}

/**
 * True when the bound element is the exact DOM object the snapshot recorded
 * for this node. A locator can silently rebind to another element with the
 * same role and name when the page reveals it through an ancestor's
 * class/style/hidden (carousels, tabs, lazy panels). Only this object
 * identity proves the action stays on the element the model selected. A
 * missing/evicted registry fails closed.
 */
export async function snapshotTargetIdentity(
  page: Page,
  snapshotId: string,
  frameId: string,
  frame: Frame,
  nodeId: string,
  element: ElementHandle<SVGElement | HTMLElement>,
): Promise<boolean> {
  const record = pageWitnesses.get(page)?.get(snapshotId)?.get(frameId);
  if (!record || record.frame !== frame || !record.registry) return false;
  try {
    const expected = await record.registry.evaluateHandle(
      (registry, id) => registry.byNodeId.get(id) ?? null,
      nodeId,
    );
    try {
      return await element.evaluate(
        (el, other) => (other as unknown) === el,
        expected,
      );
    } finally {
      await expected.dispose().catch(() => undefined);
    }
  } catch {
    // Detached frame, destroyed execution context or disposed registry.
    return false;
  }
}

/**
 * The live DOM element a plain Enter in `control` would activate, computed by
 * the snapshot's own rule. Returns null when there is no single equivalent
 * button. The element is returned as a handle so the caller can compare its
 * object identity with the button the snapshot recorded.
 */
export async function snapshotEnterButton(
  page: Page,
  snapshotId: string,
  frameId: string,
  frame: Frame,
  control: ElementHandle<SVGElement | HTMLElement>,
): Promise<ElementHandle<SVGElement | HTMLElement> | null> {
  const record = pageWitnesses.get(page)?.get(snapshotId)?.get(frameId);
  if (!record || record.frame !== frame) return null;
  try {
    const handle = await record.handle.evaluateHandle(
      (w, element) => w.enterButton(element) ?? null,
      control,
    );
    const element = handle.asElement();
    if (!element) {
      await handle.dispose().catch(() => undefined);
      return null;
    }
    return element as ElementHandle<SVGElement | HTMLElement>;
  } catch {
    // Detached frame, destroyed execution context or disposed observer.
    return null;
  }
}

/**
 * The snapshot-time element recorded for a node, held in the process-local
 * registry. Used to prove that a live button is still the approved one.
 */
export async function snapshotNodeElement(
  page: Page,
  snapshotId: string,
  frameId: string,
  frame: Frame,
  nodeId: string,
): Promise<ElementHandle<SVGElement | HTMLElement> | null> {
  const record = pageWitnesses.get(page)?.get(snapshotId)?.get(frameId);
  if (!record || record.frame !== frame || !record.registry) return null;
  try {
    const handle = await record.registry.evaluateHandle(
      (registry, id) => registry.byNodeId.get(id) ?? null,
      nodeId,
    );
    const element = handle.asElement();
    if (!element) {
      await handle.dispose().catch(() => undefined);
      return null;
    }
    return element as ElementHandle<SVGElement | HTMLElement>;
  } catch {
    return null;
  }
}

/**
 * nodeId -> the button node a plain Enter in that control would activate, for
 * every text-like control in the frame. Computed page-side from the snapshot's
 * own rule; a button that is not a snapshot node is never referenced.
 */
async function enterButtonNodeIds(
  witness: DomWitness,
  registry: JSHandle<{ byNodeId: Map<string, Element> }>,
): Promise<Record<string, string>> {
  return witness.handle.evaluate((w, reg: unknown) => {
    const registry = reg as { byNodeId: Map<string, Element> };
    const nodeIdByElement = new Map<Element, string>();
    for (const [nodeId, element] of registry.byNodeId)
      nodeIdByElement.set(element, nodeId);
    const out: Record<string, string> = {};
    for (const [nodeId, element] of registry.byNodeId) {
      const tag = element.tagName.toLowerCase();
      const textLike =
        tag === 'textarea' ||
        (tag === 'input' &&
          [
            'text',
            'email',
            'tel',
            'url',
            'search',
            'number',
            'password',
            '',
          ].includes((element as HTMLInputElement).type.toLowerCase()));
      if (!textLike) continue;
      const button = w.enterButton(element);
      if (!button) continue;
      const buttonNodeId = nodeIdByElement.get(button);
      if (buttonNodeId) out[nodeId] = buttonNodeId;
    }
    return out;
  }, registry as unknown);
}

async function newDomWitness(frame: Frame): Promise<DomWitness> {
  const handle = await frame.evaluateHandle(() => {
    const SEMANTIC_ATTRIBUTES = new Set([
      'disabled',
      'aria-disabled',
      'readonly',
      'hidden',
      'aria-hidden',
      'inert',
      'type',
      'name',
      'role',
      'aria-label',
      'aria-labelledby',
      'title',
      'href',
      'action',
      'formaction',
      'method',
      'formmethod',
      'target',
      'download',
      'value',
      'src',
      'onclick',
      'onsubmit',
      // State a click flips: a stale read here would invert the intent.
      'checked',
      'selected',
      'aria-checked',
      'aria-pressed',
      'aria-selected',
      'contenteditable',
    ]);
    const ANCESTOR_SEMANTIC_ATTRIBUTES = new Set([
      'disabled',
      'aria-disabled',
      'hidden',
      'aria-hidden',
      'inert',
      'href',
      'action',
      'formaction',
      'method',
      'formmethod',
      'target',
      'download',
      'onclick',
      'onsubmit',
    ]);
    const removedRoots = new WeakSet<Node>();
    const addedRoots = new WeakSet<Node>();
    const contentMutated = new WeakSet<Node>();
    const semanticAttrMutated = new WeakSet<Node>();
    const ancestorSemanticAttrMutated = new WeakSet<Node>();
    let hasChanges = false;

    const parentOf = (node: Node): Node | null =>
      node.parentNode ??
      (typeof ShadowRoot !== 'undefined' && node instanceof ShadowRoot
        ? node.host
        : null);

    const markAncestors = (start: Node | null, set: WeakSet<Node>) => {
      for (let cur = start; cur; cur = parentOf(cur)) {
        if (set.has(cur)) break;
        set.add(cur);
      }
    };

    const retain = (mutations: MutationRecord[]) => {
      if (mutations.length === 0) return;
      hasChanges = true;
      for (const record of mutations) {
        if (record.type === 'childList') {
          if (record.target) {
            markAncestors(record.target, contentMutated);
          }
          for (const node of record.addedNodes) {
            addedRoots.add(node);
          }
          for (const node of record.removedNodes) {
            removedRoots.add(node);
          }
        } else if (record.type === 'characterData') {
          if (record.target) {
            markAncestors(record.target, contentMutated);
          }
        } else if (record.type === 'attributes') {
          const attr = record.attributeName?.toLowerCase() ?? null;
          if (attr === null || SEMANTIC_ATTRIBUTES.has(attr)) {
            if (record.target) {
              markAncestors(record.target, semanticAttrMutated);
            }
          }
          if (attr === null || ANCESTOR_SEMANTIC_ATTRIBUTES.has(attr)) {
            if (record.target) {
              ancestorSemanticAttrMutated.add(record.target);
            }
          }
        }
      }
    };
    const observer = new MutationObserver(retain);
    observer.observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    const drain = () => {
      // The callback and takeRecords() are the two delivery paths; retain
      // both so a delivered record is never dropped.
      retain(observer.takeRecords());
    };

    // ---- the button a plain Enter in a control would activate -----------
    // Rules (keep in sync with docs and the grant's evaluateTargetGrant):
    //  1. a button-like control activates itself;
    //  2. a form's native default submit button wins;
    //  3. otherwise the first ancestor holding visible buttons decides:
    //     exactly one visible+enabled button is the equivalent button, more
    //     than one is ambiguous (none), and a dialog is the outermost scope.
    // Deliberately excluded from rule 3: plain links (a "forgot password" link
    // beside a field is not its submit control) and any button that is hidden
    // or disabled.
    const BUTTONISH =
      'button, [role="button"], input[type="submit"], input[type="button"], input[type="image"], input[type="reset"]';
    const ENTER_BUTTON_MAX_DEPTH = 6;
    const isDialogLike = (el: Element): boolean =>
      el.tagName.toLowerCase() === 'dialog' ||
      el.getAttribute('role') === 'dialog' ||
      el.getAttribute('aria-modal') === 'true';
    const isShown = (el: Element): boolean => {
      if (el.closest('[aria-hidden="true"]')) return false;
      if ((el as HTMLButtonElement).disabled) return false;
      if (el.getAttribute('aria-disabled') === 'true') return false;
      const style = window.getComputedStyle(el);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.opacity === '0'
      )
        return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const isButtonLike = (el: Element): boolean => {
      const tag = el.tagName.toLowerCase();
      if (tag === 'button') return true;
      if (tag === 'input') {
        const type = (el as HTMLInputElement).type.toLowerCase();
        return (
          type === 'submit' ||
          type === 'button' ||
          type === 'image' ||
          type === 'reset'
        );
      }
      if (tag === 'a') return (el as HTMLAnchorElement).hasAttribute('href');
      return el.getAttribute('role') === 'button';
    };
    const nativeSubmitButton = (form: HTMLFormElement): Element | null => {
      for (const el of Array.from(form.elements)) {
        const tag = el.tagName.toLowerCase();
        if (tag === 'button') {
          const type = (el as HTMLButtonElement).type.toLowerCase();
          if (type === 'submit' || !el.hasAttribute('type')) return el;
        } else if (tag === 'input') {
          const type = (el as HTMLInputElement).type.toLowerCase();
          if (type === 'submit' || type === 'image') return el;
        }
      }
      return null;
    };
    const enterButton = (control: Element): Element | null => {
      if (isButtonLike(control)) return control;
      const form = (control as HTMLInputElement).form ?? null;
      if (form) {
        const native = nativeSubmitButton(form);
        if (native) return native;
      }
      let ancestor: Element | null = (form ?? control).parentElement;
      for (let depth = 0; ancestor && depth < ENTER_BUTTON_MAX_DEPTH; depth++) {
        if (ancestor === document.body || ancestor === document.documentElement)
          return null;
        const buttons = Array.from(ancestor.querySelectorAll(BUTTONISH)).filter(
          isShown,
        );
        if (buttons.length > 0)
          return buttons.length === 1 ? buttons[0]! : null;
        if (isDialogLike(ancestor)) return null;
        ancestor = ancestor.parentElement;
      }
      return null;
    };

    return {
      changed: () => {
        drain();
        return hasChanges;
      },
      targetUnchanged: (element: unknown) => {
        drain();
        if (!element || !(element as Node).isConnected) return false;
        const target = element as Node;
        // Reject when the target itself was removed/inserted/moved, or when
        // its own content or semantic attributes (including descendants) changed.
        if (
          removedRoots.has(target) ||
          addedRoots.has(target) ||
          contentMutated.has(target) ||
          semanticAttrMutated.has(target)
        ) {
          return false;
        }
        // Reject when any ancestor was removed/inserted/replaced or had an
        // ancestor-scoped semantic/visibility/form-action attribute mutated.
        // Adding/removing unrelated siblings in parentNode or toggling purely
        // visual focus/hover classes does not invalidate the pinned target.
        for (let cur = parentOf(target); cur; cur = parentOf(cur)) {
          if (
            removedRoots.has(cur) ||
            addedRoots.has(cur) ||
            ancestorSemanticAttrMutated.has(cur)
          ) {
            return false;
          }
        }
        return true;
      },
      enterButton: (element: unknown) =>
        element ? enterButton(element as Element) : null,
      stop: () => observer.disconnect(),
    };
  });
  return { frame, handle };
}

/** Browser automation can observe cross-origin frame DOM unlike page JS.
 * Constrain observations/actions to the approved main origin. The only
 * opaque child URLs allowed are inherited about:blank and about:srcdoc.
 */
export function isSameOriginOwnedFrame(frame: Frame, main: Frame): boolean {
  const origin = new URL(main.url()).origin;
  if (origin === 'null' && main.url() !== 'about:blank') return frame === main;
  let current: Frame | null = frame;
  while (current && current !== main) {
    const url = current.url();
    if (url !== 'about:blank' && url !== 'about:srcdoc') {
      try {
        if (origin === 'null') return false;
        if (new URL(url).origin !== origin) return false;
      } catch {
        return false;
      }
    }
    current = current.parentFrame();
  }
  return current === main;
}

/**
 * Generates a clean, schema-conforming BrowserSnapshot with sensitive data scrubbed.
 */
export async function captureBrowserSnapshot(
  page: Page,
  options: SnapshotOptions = {},
): Promise<BrowserSnapshot> {
  const prepare = options.prepare;
  prepare?.assertActive();
  trackPageMainDocumentResponses(page);
  const snapshotId = randomUUID();
  const pageId = options.pageId || randomUUID();
  const stateVersion = options.stateVersion ?? 1;
  const rawUrl = page.url();
  const normalizedDocUrl = normalizeMainDocumentUrl(rawUrl);
  const displayUrl = sanitizeUrl(rawUrl).slice(0, 8192);
  let resolvedResponseStatus: number | null;
  if (typeof options.lastResponseStatus === 'number') {
    resolvedResponseStatus = options.lastResponseStatus;
    if (normalizedDocUrl) {
      recordTrackedMainDocumentStatus(page, rawUrl, options.lastResponseStatus);
    }
  } else if (
    'lastResponseStatus' in options &&
    options.lastResponseStatus === null
  ) {
    resolvedResponseStatus = null;
    clearTrackedMainDocumentStatus(page);
  } else {
    resolvedResponseStatus = getTrackedMainDocumentStatus(page, rawUrl);
  }
  const title = await page.title().catch(() => null);
  prepare?.assertActive();
  const viewportSize = page.viewportSize() || { width: 1280, height: 720 };

  const frameIds: string[] = ['main'];
  const allNodes: SnapshotNode[] = [];
  const allTables: SnapshotTable[] = [];
  const allCollapsedMenuItems: NonNullable<
    BrowserSnapshot['dropdownInventory']
  >['collapsedItems'] = [];
  const allUnexpandedDropdownTriggers: string[] = [];
  let collapsedMenuItemsOmitted = 0;
  let unexpandedDropdownTriggersOmitted = 0;
  let dropdownInventoryScanIncomplete = false;
  let tablesOmitted = 0;
  const frameStateDigests: string[] = [];
  const pinnedIconNodeKeys = new Set<string>();
  const domWitnesses = new Map<string, DomWitness>();
  const assertActive = prepare
    ? () => {
        try {
          prepare.assertActive();
        } catch (error) {
          discardWitnesses(domWitnesses);
          throw error;
        }
      }
    : undefined;
  let isTruncated = false;
  let capturedMainFrame = false;
  let mainModalBlocksSubframes = false;

  const frames = page.frames();
  const initialMainFrame =
    typeof (page as { mainFrame?: unknown }).mainFrame === 'function'
      ? page.mainFrame()
      : frames[0];
  const mainFrameUrl =
    typeof initialMainFrame?.url === 'function'
      ? initialMainFrame.url()
      : rawUrl;
  const mainOrigin = (() => {
    try {
      const parsed = new URL(mainFrameUrl);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:'
        ? parsed.origin
        : null;
    } catch {
      return null;
    }
  })();

  for (let i = 0; i < frames.length; i++) {
    assertActive?.();
    const frame = frames[i]!;
    const resolvedMain =
      typeof (page as { mainFrame?: unknown }).mainFrame === 'function'
        ? page.mainFrame()
        : (initialMainFrame ?? frame);
    const isMain = frame === resolvedMain;
    const frameId = isMain
      ? 'main'
      : `frame-${i}-${frame.name() || 'subframe'}`.slice(0, 120);

    if (!isMain && mainModalBlocksSubframes) continue;

    if (!isMain && !frameIds.includes(frameId)) {
      frameIds.push(frameId);
    }

    try {
      // Do not disclose cross-origin frame text to the model even if
      // Playwright is technically capable of evaluating its DOM.
      if (!isSameOriginOwnedFrame(frame, resolvedMain))
        throw new Error('FRAME_ORIGIN_NOT_ALLOWED');
      const witness = await newDomWitness(frame);
      // Evaluate within frame context
      let frameExtract: Awaited<ReturnType<typeof extractNodesFromFrame>>;
      try {
        prepare?.assertActive();
        frameExtract = await extractNodesFromFrame(
          frame,
          frameId,
          prepare?.assertActive,
          options.recorder?.redactAuthenticationText?.bind(options.recorder),
          mainOrigin,
          mainFrameUrl,
        );
      } catch (error) {
        const witnesses = new Map([[frameId, witness]]);
        if (prepare) discardWitnesses(witnesses);
        else await disposeWitnesses(witnesses);
        throw error;
      }
      domWitnesses.set(frameId, {
        ...witness,
        registry: frameExtract.registry,
      });
      prepare?.assertActive();
      if (isMain) {
        capturedMainFrame = true;
        if (frameExtract.modalBlocksSubframes) mainModalBlocksSubframes = true;
      }
      if (frameExtract.stateDigest) {
        frameStateDigests.push(`${frameId}:${frameExtract.stateDigest}`);
      }
      const dropdownInventory = frameExtract.dropdownInventory;
      dropdownInventoryScanIncomplete ||= dropdownInventory.scanIncomplete;
      collapsedMenuItemsOmitted += dropdownInventory.collapsedItemsOmitted;
      unexpandedDropdownTriggersOmitted +=
        dropdownInventory.unexpandedTriggersOmitted;
      for (const item of dropdownInventory.collapsedItems) {
        if (allCollapsedMenuItems.length < 100)
          allCollapsedMenuItems.push(item);
        else collapsedMenuItemsOmitted++;
      }
      for (const trigger of dropdownInventory.unexpandedTriggers) {
        if (allUnexpandedDropdownTriggers.length < 100)
          allUnexpandedDropdownTriggers.push(trigger);
        else unexpandedDropdownTriggersOmitted++;
      }
      if (frameExtract.truncated) isTruncated = true;
      // Record which button a plain Enter in each text control would activate.
      // The witness runs the same rule live, so the grant and the executor
      // compare one definition of "equivalent button".
      const enterButtons = await enterButtonNodeIds(
        witness,
        frameExtract.registry,
      ).catch(() => null);
      prepare?.assertActive();
      const frameNodes = enterButtons
        ? frameExtract.nodes.map((node) => {
            const enterButtonNodeId = enterButtons[node.nodeId];
            return enterButtonNodeId ? { ...node, enterButtonNodeId } : node;
          })
        : frameExtract.nodes;
      for (const table of frameExtract.tables) {
        if (allTables.length >= MAX_SNAPSHOT_TABLES) {
          tablesOmitted += 1;
          continue;
        }
        allTables.push(
          cleanSnapshotTable(
            table,
            options.recorder?.redactAuthenticationText?.bind(options.recorder),
          ),
        );
      }
      tablesOmitted += frameExtract.tablesOmitted;
      const remaining = Math.max(0, 1000 - allNodes.length);
      if (frameNodes.length > remaining) isTruncated = true;
      const admittedNodes = frameNodes.slice(0, remaining);
      if (frameExtract.pinnedIconNodeIds?.length) {
        const admittedIds = new Set(admittedNodes.map((node) => node.nodeId));
        for (const iconNodeId of frameExtract.pinnedIconNodeIds) {
          if (admittedIds.has(iconNodeId)) {
            pinnedIconNodeKeys.add(`${frameId}\u0000${iconNodeId}`);
          }
        }
      }
      const hintCandidates = admittedNodes
        .filter(isNamelessInteractiveControl)
        .map((node) => node.nodeId);
      const iconRedactor = options.recorder?.redactAuthenticationText
        ? options.recorder.redactAuthenticationText.bind(options.recorder)
        : (value: string) => value;
      const frameHints = hintCandidates.length
        ? await extractFrameIconHints(
            frame,
            frameExtract.registry,
            hintCandidates,
            (value) => scrubCaptionAssignments(iconRedactor(value)),
          ).catch(() => new Map())
        : new Map();
      prepare?.assertActive();
      for (const node of admittedNodes) {
        const iconHint = frameHints.get(node.nodeId);
        allNodes.push(iconHint ? { ...node, iconHint } : node);
      }
    } catch (error) {
      assertActive?.();
      if (isMain && isSnapshotPageOrBrowserGone(page)) {
        if (prepare) discardWitnesses(domWitnesses);
        else await disposeWitnesses(domWitnesses);
        throw error;
      }
      // Inaccessible frame (cross-origin or detached)
      dropdownInventoryScanIncomplete = true;
      if (!isMain && !frameIds.includes(frameId)) {
        frameIds.push(frameId);
      }
      if (allNodes.length < 1000) {
        allNodes.push({
          nodeId: `inaccessible-${frameId}`.slice(0, 120),
          frameId,
          role: 'iframe',
          name: 'Inaccessible frame',
          text: 'Cross-origin frame content cannot be accessed directly',
          visible: true,
          enabled: false,
          bounds: { left: 0, top: 0, width: 0, height: 0 },
        });
      }
    }

    if (allNodes.length >= 1000) {
      isTruncated = true;
      dropdownInventoryScanIncomplete = true;
      break;
    }
  }
  if (!capturedMainFrame && isSnapshotPageOrBrowserGone(page)) {
    if (prepare) discardWitnesses(domWitnesses);
    else await disposeWitnesses(domWitnesses);
    throw new Error('BROWSER_UNAVAILABLE');
  }

  // A field may only point at a button that survived into this snapshot.
  const presentNodeIds = new Set<string>();
  const ambiguousNodeIds = new Set<string>();
  for (const { frameId, nodeId } of allNodes) {
    const key = `${frameId}\u0000${nodeId}`;
    if (presentNodeIds.has(key)) ambiguousNodeIds.add(key);
    presentNodeIds.add(key);
  }
  for (const node of allNodes) {
    if (
      node.enterButtonNodeId &&
      !presentNodeIds.has(`${node.frameId}\u0000${node.enterButtonNodeId}`)
    )
      delete node.enterButtonNodeId;
    if (
      node.relatedNodeId &&
      !presentNodeIds.has(`${node.frameId}\u0000${node.relatedNodeId}`)
    )
      delete node.relatedNodeId;
    if (node.nativeImplicitSubmitNodeId) {
      const submitterKey = `${node.frameId}\u0000${node.nativeImplicitSubmitNodeId}`;
      if (
        !presentNodeIds.has(submitterKey) ||
        ambiguousNodeIds.has(submitterKey)
      ) {
        delete node.nativeImplicitSubmitNodeId;
        if (node.nativeFormAction === 'implicit_post_button')
          delete node.nativeFormAction;
      }
    }
  }

  assertActive?.();
  // The regular path drains observations exactly as before. A speculative
  // write retry may still expire during summaries, validation or its last
  // promise continuation, so it cannot consume either queue here.
  const dialogs = prepare ? [] : (options.recorder?.takeDialogs(page) ?? []);
  const downloads = prepare
    ? []
    : ((await options.recorder?.takeDownloads(page)) ?? []);

  // Retrieve summaries from recorder
  const summaries = options.recorder
    ? options.recorder.getSnapshotSummaries()
    : {
        networkSummary: [],
        consoleSummary: [],
        truncated: false,
        redacted: true,
      };
  assertActive?.();

  const openPages = options.collectOpenPages
    ? await options
        .collectOpenPages({
          skipWait: Boolean(prepare),
          activeTitle: title,
        })
        .catch(() => undefined)
    : undefined;
  assertActive?.();

  const snapshot: BrowserSnapshot = {
    snapshotId,
    pageId,
    frameIds: frameIds.slice(0, 100),
    displayUrl,
    title: title?.slice(0, 500) ?? '',
    responseStatus: resolvedResponseStatus,
    capturedAt: new Date().toISOString(),
    stateVersion,
    viewport: {
      width: Math.max(100, Math.min(10000, viewportSize.width)),
      height: Math.max(100, Math.min(10000, viewportSize.height)),
    },
    nodes: allNodes.slice(0, 1000),
    dropdownInventory: {
      collapsedItems: allCollapsedMenuItems,
      collapsedItemsOmitted: collapsedMenuItemsOmitted,
      unexpandedTriggers: allUnexpandedDropdownTriggers,
      unexpandedTriggersOmitted: unexpandedDropdownTriggersOmitted,
      scanIncomplete: dropdownInventoryScanIncomplete,
    },
    ...(allTables.length ? { tables: allTables } : {}),
    ...(tablesOmitted ? { tablesOmitted } : {}),
    screenshotRef: options.screenshotRef || null,
    networkSummary: summaries.networkSummary.slice(0, 100),
    consoleSummary: summaries.consoleSummary.slice(0, 50),
    // Only a clipped node observation counts as truncated. Capped
    // network/console *summaries* must not mark a complete DOM as incomplete:
    // consumers use this flag to decide whether the observed page can prove
    // an element's absence and whether the sign-in page really came back.
    truncated: isTruncated,
    ...(options.settled === false ? { settled: false } : {}),
    ...(dialogs.length ? { dialogs } : {}),
    ...(downloads.length ? { downloads } : {}),
    ...(openPages && openPages.length >= 2
      ? { openPages: openPages.slice(0, 20) }
      : {}),
    redacted: true,
  };

  // Validate output against contracts schema
  const validation = validateContract('BrowserSnapshot', snapshot);
  if (!validation.success) {
    if (prepare) discardWitnesses(domWitnesses);
    else await disposeWitnesses(domWitnesses);
    const errorDetails = validation.errors
      .map((e) => `${e.instancePath} ${e.message}`)
      .join(', ');
    throw new Error(
      `Generated BrowserSnapshot violated contract schema: ${errorDetails}`,
    );
  }
  if (frameStateDigests.length > 0) {
    snapshotStateDigests.set(
      snapshot,
      createHash('sha256')
        .update(JSON.stringify(frameStateDigests))
        .digest('hex')
        .slice(0, 16),
    );
  }
  if (pinnedIconNodeKeys.size > 0) {
    snapshotPinnedIconButtons.set(snapshot, pinnedIconNodeKeys);
  }
  // Capture attaches a contract-approved iconHint directly to its SnapshotNode.

  assertActive?.();
  const register = () => {
    let registered = pageWitnesses.get(page);
    if (!registered) {
      registered = new Map();
      pageWitnesses.set(page, registered);
    }
    registered.set(snapshotId, domWitnesses);
    return registered;
  };
  const evictOldest = (registered: ReturnType<typeof register>) => {
    const oldestId = registered.keys().next().value;
    if (!oldestId) return undefined;
    const oldest = registered.get(oldestId);
    registered.delete(oldestId);
    return oldest;
  };
  if (prepare) {
    let settled = false;
    prepare.prepared({
      accept: () => {
        if (settled) return;
        settled = true;
        // The bounded caller has chosen this snapshot (even if it is only
        // diagnostic evidence). Do not perform these destructive effects on
        // an abandoned candidate or let eviction delay its publication.
        const lateDialogs = options.recorder?.takeDialogs(page) ?? [];
        const queuedDownloads =
          options.recorder?.takeQueuedDownloads(page) ?? [];
        if (lateDialogs.length) snapshot.dialogs = lateDialogs;
        if (queuedDownloads.length) snapshot.downloads = queuedDownloads;
        const registered = register();
        while (registered.size > MAX_SNAPSHOT_WITNESSES_PER_PAGE) {
          const oldest = evictOldest(registered);
          if (!oldest) break;
          discardWitnesses(oldest);
        }
      },
      discard: () => {
        if (settled) return;
        settled = true;
        discardWitnesses(domWitnesses);
      },
    });
  } else {
    const registered = register();
    // Bound retained observers/JS handles; evicted snapshots fail closed.
    while (registered.size > MAX_SNAPSHOT_WITNESSES_PER_PAGE) {
      const oldest = evictOldest(registered);
      if (!oldest) break;
      await disposeWitnesses(oldest);
    }
  }

  // A valid fallback snapshot is still not a complete post-action observation.
  if (
    options.onIncomplete &&
    (title === null || !capturedMainFrame || page.isClosed())
  )
    options.onIncomplete();
  return snapshot;
}

type ExtractedNode = Omit<SnapshotNode, 'sensitive' | 'href'> & {
  isSensitive: boolean;
  rawHref?: string;
};

const MAX_SNAPSHOT_TABLES = 20;
const MAX_SNAPSHOT_TABLE_CELL_TEXT = 300;

export function cleanDropdownInventory(
  inventory: NonNullable<BrowserSnapshot['dropdownInventory']>,
  redact: (value: string) => string = (value) => value,
): NonNullable<BrowserSnapshot['dropdownInventory']> {
  const clean = (value: string) =>
    Array.from(
      sanitizeText(cleanSnapshotCaption(value, 200, redact))
        .replace(/\s+/gu, ' ')
        .trim(),
    )
      .slice(0, 40)
      .join('');
  return {
    collapsedItems: inventory.collapsedItems.flatMap((item) => {
      const name = clean(item.name);
      if (!name) return [];
      const triggerName = item.triggerName ? clean(item.triggerName) : '';
      return [{ name, ...(triggerName ? { triggerName } : {}) }];
    }),
    collapsedItemsOmitted: inventory.collapsedItemsOmitted,
    unexpandedTriggers: inventory.unexpandedTriggers.map(clean).filter(Boolean),
    unexpandedTriggersOmitted: inventory.unexpandedTriggersOmitted,
    scanIncomplete: inventory.scanIncomplete,
  };
}

/** Table text leaves the page through the same redaction as node captions. */
function cleanSnapshotTable(
  table: SnapshotTable,
  redact: (value: string) => string = (value) => value,
): SnapshotTable {
  let cellsTruncated = table.cellsTruncated;
  const clean = (value: string, limit: number) => {
    const text = sanitizeText(
      scrubCaptionAssignments(redact(value))
        .replaceAll('\0', '\uFFFD')
        .replace(/[\uD800-\uDFFF]/gu, '\uFFFD'),
    )
      .replace(/https?:\/\/[^\s"'<>]+/gi, sanitizeUrl)
      .replace(/\s+/g, ' ')
      .trim();
    const chars = Array.from(text);
    return chars.length > limit
      ? { text: chars.slice(0, limit).join(''), cut: 1 }
      : { text, cut: 0 };
  };
  const rows = table.rows.map((row) => ({
    ...row,
    cells: row.cells.map((value) => {
      const cell = clean(value, MAX_SNAPSHOT_TABLE_CELL_TEXT);
      cellsTruncated += cell.cut;
      return cell.text;
    }),
  }));
  return {
    ...table,
    headers: table.headers.map((value) => clean(value, 200).text),
    ...(table.pagination
      ? { pagination: clean(table.pagination, 400).text }
      : {}),
    sort: table.sort.map((item) => ({
      ...item,
      column: clean(item.column, 200).text,
    })),
    rows,
    cellsTruncated,
  };
}

/**
 * Extracts interactive and content nodes from a Playwright Frame.
 * Strictly redacts passwords, hidden inputs, storage, and sensitive queries.
 *
 * Beside the legacy interactive/content selector, the snapshot now also records
 * what a user can actually read: visible text that is not itself a control
 * (form validation messages, toasts, hints, body copy) and the current content
 * of value-bearing controls. Text nodes are appended *after* every control and
 * have their own budget, so they can never crowd a control out of the snapshot.
 */
async function extractNodesFromFrame(
  frame: Frame,
  frameId: string,
  assertActive?: () => void,
  redact?: (value: string) => string,
  mainOrigin: string | null = null,
  mainFallbackUrl?: string,
): Promise<{
  nodes: SnapshotNode[];
  truncated: boolean;
  modalBlocksSubframes: boolean;
  stateDigest?: string;
  pinnedIconNodeIds?: string[];
  tables: SnapshotTable[];
  tablesOmitted: number;
  dropdownInventory: NonNullable<BrowserSnapshot['dropdownInventory']>;
  registry: JSHandle<TargetRegistry>;
}> {
  const args = {
    fId: frameId,
    ant: ANT_SELECT_TRIGGER,
    elPlus: ELEMENT_PLUS_SELECT_TRIGGER,
    elOpt: ELEMENT_PLUS_DROPDOWN_OPTION,
    credentialPattern: CAPTION_CREDENTIAL.source,
  };
  const handle = await frame.evaluateHandle((params) => {
    const { fId, ant, elPlus, elOpt, credentialPattern } = params;
    const DROPDOWN_MENU_ITEM_SELECTOR =
      '[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],.el-dropdown-menu__item,.ant-dropdown-menu-item,.ant-dropdown-menu-submenu-title';
    const DROPDOWN_MENU_ROOT_SELECTOR =
      '[role="menu"],.el-dropdown-menu,.ant-dropdown-menu';
    const DROPDOWN_TRIGGER_CLASS_SELECTOR =
      '.el-dropdown-link,.ant-dropdown-trigger,.ant-dropdown-link';
    const DROPDOWN_SELECT_SURFACE_SELECTOR =
      'select,[role="combobox"],.el-select,.el-select-v2,.el-cascader,.ant-select,[role="listbox"],.el-select__popper,.el-select-dropdown,.el-cascader__dropdown,.el-cascader-panel,.ant-select-dropdown,.ant-cascader-dropdown,.ant-picker-dropdown';
    const selector = [
      'button',
      'a[href]',
      'input',
      'select',
      'textarea',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'main',
      'nav',
      'details',
      'summary',
      'table',
      'canvas',
      '[role]',
      '[data-testid]',
      '[data-test]',
      '[tabindex]',
      ant,
      elPlus,
    ].join(',');
    // Controls whose own text already covers everything inside them. A text run
    // nested in one of these would only duplicate the control's text.
    const CONTROL_TEXT_OWNER = `button,a[href],select,textarea,input,option,optgroup,summary,canvas,${ant},${elPlus},${elOpt}`;
    const ELEMENT_DROPDOWN_POPPER =
      '.el-select__popper,.el-select-v2__popper,.el-select-dropdown,.el-cascader__dropdown,.el-cascader-panel';
    // Live regions that already become a control node carrying their text.
    // Element Plus select/cascader poppers reuse role="tooltip"; exclude them
    // so dropdown and cascader options stay individually visible in snapshots.
    const LIVE_REGION =
      '[role="alert"],[role="status"],[role="log"],[role="tooltip"]:not(.el-select__popper):not(.el-select-v2__popper):not(.el-select-dropdown):not(.el-cascader__dropdown):not(.el-cascader-panel)';
    // How far above a text run its form item may sit.
    const GROUP_DEPTH = 6;
    // Page-level containers are never "the form item" a text belongs to: their
    // text is body copy, not a field's hint, even when the page happens to hold
    // a single field.
    const STRUCTURAL_TAGS = new Set([
      'form',
      'main',
      'section',
      'article',
      'aside',
      'header',
      'footer',
      'nav',
      'table',
      'dialog',
      'fieldset',
      'ul',
      'ol',
      'body',
      'html',
    ]);
    const STRUCTURAL_ROLES = new Set([
      'form',
      'dialog',
      'main',
      'region',
      'group',
      'list',
      'navigation',
      'table',
    ]);
    const isStructural = (el: Element): boolean => {
      if (STRUCTURAL_TAGS.has(el.tagName.toLowerCase())) return true;
      const role = el.getAttribute('role');
      return typeof role === 'string' && STRUCTURAL_ROLES.has(role);
    };
    const MAX_CONTROLS = 1000;
    // Visible text is admitted in two classes so ordinary body copy can never
    // spend the budget a validation message needs.
    const MAX_TEXT_NODES = 400;
    const MAX_TEXT_CANDIDATES = 2000;
    const MAX_SCAN = 5000;
    const VALUE_LIMIT = 200;
    const TEXT_LIMIT = 2000;
    // Never read live values for these types. Input button captions use the
    // displayed attribute below instead.
    const UNREAD_VALUE_TYPES = new Set([
      'checkbox',
      'radio',
      'file',
      'submit',
      'button',
      'reset',
      'image',
    ]);

    const INPUT_BUTTON_CAPTION_TYPES = new Set(['button', 'submit', 'reset']);
    const IMPLICIT_SUBMIT_INPUT_TYPES = new Set([
      'text',
      'email',
      'tel',
      'url',
      'search',
      'number',
      'password',
    ]);
    const BLOCKS_IMPLICIT_SUBMISSION = new Set([
      ...IMPLICIT_SUBMIT_INPUT_TYPES,
      'date',
      'month',
      'week',
      'time',
      'datetime-local',
    ]);
    const isNativeSubmitter = (
      el: Element,
    ): el is HTMLButtonElement | HTMLInputElement =>
      (el instanceof HTMLButtonElement && el.type === 'submit') ||
      (el instanceof HTMLInputElement &&
        (el.type === 'submit' || el.type === 'image'));
    const formMethod = (form: HTMLFormElement) =>
      Element.prototype.getAttribute.call(form, 'method')?.toLowerCase();
    const submitterMethod = (
      el: HTMLButtonElement | HTMLInputElement,
      form: HTMLFormElement,
    ) => el.getAttribute('formmethod')?.toLowerCase() ?? formMethod(form);

    // The legacy snapshot only traversed light DOM. Open Shadow Roots are
    // accessible browser DOM but excluded by document.querySelectorAll,
    // causing the AI to invent targets even though Playwright can locate them.
    // Traverse open roots only, with a hard shared work cap. Closed roots
    // remain opaque; there is no shadow-root piercing or instrumentation.
    const elements: Element[] = [];
    const dropdownMenuRoots: Element[] = [];
    const dropdownMenuItems: Element[] = [];
    const dropdownTriggers: Element[] = [];
    const dropdownReferenceTriggers: Element[] = [];
    const dropdownElementsById = new Map<string, Element>();
    const dropdownDuplicateIds = new Set<string>();
    // Visible text candidates. A hidden element must never take a candidate
    // slot: a collapsed menu or an unexpanded select can hold hundreds of
    // invisible strings ahead of the one visible notice appended to the body.
    const textCandidates: Array<{
      el: Element;
      rect: DOMRect;
      background?: true;
      explicitRole?: string;
    }> = [];
    let textCandidateOverflow = false;
    const directText = (el: Element): string => {
      let out = '';
      for (const child of el.childNodes)
        if (child.nodeType === 3) out += child.nodeValue ?? '';
      return out.replace(/\s+/g, ' ').trim();
    };
    // The current item of a pager, tab bar, menu or option list. Standard
    // ARIA state first; many component libraries mark the current page or tab
    // only with a class (Element UI: li.number.active), so a whole class token
    // that names the state counts too, on the element or its list item.
    const hasClass = (el: Element | null, token: string): boolean =>
      !!el && Array.from(el.classList ?? []).includes(token);
    const SELECTED_CLASS =
      /^(?:is-)?(?:active|selected|current|checked)$|[-_](?:active|selected|current|checked)$/;
    const hasSelectedClass = (el: Element | null): boolean =>
      !!el &&
      Array.from(el.classList ?? []).some((token) =>
        SELECTED_CLASS.test(token.toLowerCase()),
      );
    const extractElTagText = (tag: Element): string => {
      const collect = (node: Node): string => {
        if (node.nodeType === 3) return node.nodeValue ?? '';
        const childEl = node as Element;
        if (typeof childEl.tagName !== 'string') return '';
        if (
          hasClass(childEl, 'el-tag__close') ||
          childEl.tagName.toLowerCase() === 'svg'
        ) {
          return '';
        }
        let out = '';
        for (const grand of childEl.childNodes ?? []) {
          out += collect(grand);
        }
        return out;
      };
      const contentEl =
        typeof tag.querySelector === 'function'
          ? (tag.querySelector('.el-tag__content') ??
            tag.querySelector('.el-select__tags-text'))
          : null;
      return collect(contentEl ?? tag)
        .replace(/\s+/g, ' ')
        .trim();
    };
    const CHECKABLE_WRAPPER_SELECTOR =
      '.el-checkbox,.el-radio,.el-switch,.ant-checkbox-wrapper,.ant-radio-wrapper';
    const CHECKABLE_INNER_SELECTOR =
      '.el-checkbox__input,.el-radio__input,.ant-checkbox,.ant-radio';
    const CHECKABLE_ANY_SELECTOR = `${CHECKABLE_WRAPPER_SELECTOR},${CHECKABLE_INNER_SELECTOR},.ant-switch`;
    const isCheckableContainerChecked = (
      container: Element | null,
    ): boolean => {
      if (!container) return false;
      if (
        hasClass(container, 'is-checked') ||
        hasClass(container, 'ant-checkbox-checked') ||
        hasClass(container, 'ant-radio-checked') ||
        hasClass(container, 'ant-switch-checked') ||
        hasClass(container, 'ant-checkbox-wrapper-checked') ||
        hasClass(container, 'ant-radio-wrapper-checked') ||
        container.getAttribute('aria-checked') === 'true'
      ) {
        return true;
      }
      if (typeof container.querySelector === 'function') {
        const innerChecked = container.querySelector(
          '.el-checkbox__input.is-checked,.el-radio__input.is-checked,.ant-checkbox-checked,.ant-radio-checked',
        );
        if (
          innerChecked &&
          (innerChecked === container ||
            innerChecked.closest(CHECKABLE_WRAPPER_SELECTOR) === container)
        ) {
          return true;
        }
        const nativeInput = container.querySelector(
          'input[type="checkbox"],input[type="radio"]',
        );
        if (
          nativeInput instanceof HTMLInputElement &&
          nativeInput.checked &&
          (nativeInput.closest(CHECKABLE_WRAPPER_SELECTOR) === container ||
            nativeInput.closest(CHECKABLE_INNER_SELECTOR) === container)
        ) {
          return true;
        }
      }
      return false;
    };
    const CASCADER_CHECKED_CONTROL =
      'input[type="radio"]:checked,input[type="checkbox"]:checked,.el-radio.is-checked,.el-checkbox.is-checked,.el-radio__input.is-checked,.el-checkbox__input.is-checked,[role="radio"][aria-checked="true"],[role="checkbox"][aria-checked="true"]';
    const isCascaderNodeSelected = (node: Element | null): boolean => {
      if (!node || !hasClass(node, 'el-cascader-node')) return false;
      if (
        hasClass(node, 'in-active-path') ||
        hasClass(node, 'in-checked-path') ||
        hasSelectedClass(node)
      )
        return true;
      if (typeof node.querySelectorAll !== 'function') return false;
      return Array.from(node.querySelectorAll(CASCADER_CHECKED_CONTROL)).some(
        (control) => control.closest('.el-cascader-node') === node,
      );
    };
    const isSelected = (el: Element): boolean => {
      // Read native state even when a component's decoration is out of sync.
      if (
        el instanceof HTMLInputElement &&
        (el.type === 'checkbox' || el.type === 'radio')
      )
        return el.checked;
      // Element Plus 2.1.10 hardcodes aria-checked="false" on .el-checkbox__input
      // even when checked; prefer real input.checked and .is-checked classes.
      if (
        typeof el.matches === 'function' &&
        el.matches(CHECKABLE_ANY_SELECTOR)
      ) {
        if (isCheckableContainerChecked(el)) return true;
        if (el.matches(CHECKABLE_INNER_SELECTOR)) {
          const owner = el.closest(CHECKABLE_WRAPPER_SELECTOR);
          if (isCheckableContainerChecked(owner)) return true;
        }
        return el.getAttribute('aria-checked') === 'true';
      }
      // Visible label spans inside Element Plus / AntD checkbox or radio
      // (often the only visible snapshot node when input is opacity:0 0x0).
      if (
        hasClass(el, 'el-checkbox__label') ||
        hasClass(el, 'el-radio__label')
      ) {
        const owner = el.closest('.el-checkbox,.el-radio');
        if (owner) return isCheckableContainerChecked(owner);
      }
      if (
        el.tagName.toLowerCase() === 'span' &&
        el.parentElement &&
        (hasClass(el.parentElement, 'ant-checkbox-wrapper') ||
          hasClass(el.parentElement, 'ant-radio-wrapper'))
      ) {
        return isCheckableContainerChecked(el.parentElement);
      }
      if (
        el.getAttribute('aria-selected') === 'true' ||
        el.getAttribute('aria-pressed') === 'true' ||
        el.getAttribute('aria-checked') === 'true'
      )
        return true;
      const current = el.getAttribute('aria-current');
      if (current && current !== 'false') return true;
      if (hasClass(el, 'el-cascader-node')) return isCascaderNodeSelected(el);
      const cascaderAncestor =
        el.getAttribute('aria-checked') !== 'false' &&
        el.getAttribute('aria-selected') !== 'false' &&
        !el.closest('.el-radio,.el-checkbox,[role="radio"],[role="checkbox"]')
          ? el.closest('.el-cascader-node')
          : null;
      if (cascaderAncestor && isCascaderNodeSelected(cascaderAncestor))
        return true;
      const parent = el.parentElement;
      return (
        hasSelectedClass(el) ||
        (parent?.tagName.toLowerCase() === 'li' && hasSelectedClass(parent))
      );
    };
    const checkRenderedVisibility = (
      el: Element & {
        checkVisibility?: (options?: {
          checkOpacity?: boolean;
          checkVisibilityCSS?: boolean;
        }) => boolean;
      },
    ): boolean => {
      if (typeof el.checkVisibility === 'function') {
        try {
          return el.checkVisibility({
            checkOpacity: true,
            checkVisibilityCSS: true,
          });
        } catch {
          /* fall through to the explicit checks */
        }
      }
      const style = window.getComputedStyle(el);
      return style.display !== 'none' && style.visibility === 'visible';
    };
    const checkVisibility = (el: Element): boolean =>
      !el.closest('[aria-hidden="true"]') && checkRenderedVisibility(el);
    // Active modal scoping: when a blocking modal overlay/dialog is open,
    // background controls behind the backdrop are excluded so the model only
    // sees and acts on the modal (plus any higher-layer teleported poppers,
    // dropdowns or alerts mounted on body). Non-modal overlays, plain popups,
    // and non-modal `<dialog open>` (without showModal()/:modal or aria-modal)
    // do not activate modal scoping.
    const MODAL_OVERLAY_CLASSES = new Set([
      'el-overlay',
      'el-dialog__wrapper',
      'el-message-box__wrapper',
      'el-drawer__wrapper',
      'ant-modal-wrap',
    ]);
    const isModalOverlayWrapper = (el: Element): boolean =>
      Array.from(el.classList ?? []).some((token) =>
        MODAL_OVERLAY_CLASSES.has(token),
      );
    const MODAL_OVERLAY_SELECTOR =
      '.el-overlay,.el-dialog__wrapper,.el-message-box__wrapper,.el-drawer__wrapper,.ant-modal-wrap';
    const MODAL_SURFACE_SELECTOR =
      '.el-dialog,.el-drawer,.el-message-box,.ant-modal,[role="dialog"],[role="alertdialog"]';
    const MODAL_CANDIDATE_SELECTOR = `dialog[open],[aria-modal="true"],${MODAL_OVERLAY_SELECTOR}`;
    const FLOATING_LAYER_SELECTOR = [
      '.el-select__popper',
      '.el-select-v2__popper',
      '.el-select-dropdown',
      '.el-cascader__dropdown',
      '.el-picker__popper',
      '.el-dropdown__popper',
      '.el-popper',
      '.el-message',
      '.el-notification',
      '.ant-select-dropdown',
      '.ant-cascader-dropdown',
      '.ant-dropdown',
      '.ant-picker-dropdown',
      '.ant-message',
      '.ant-notification',
      '[role="listbox"]',
      '[role="menu"]',
      '[role="alertdialog"]',
      '[role="alert"]',
    ].join(',');
    const POPPER_HOST_SELECTOR =
      '.el-popper,.ant-select-dropdown,.ant-cascader-dropdown,.ant-dropdown,.ant-picker-dropdown';
    const matchesSafe = (el: Element, css: string): boolean => {
      try {
        return typeof el.matches === 'function' && el.matches(css);
      } catch {
        return false;
      }
    };
    const isNativeTopLayerModal = (el: Element): boolean =>
      el.tagName.toLowerCase() === 'dialog' &&
      el.hasAttribute('open') &&
      matchesSafe(el, ':modal');
    const containsAcrossShadow = (ancestor: Element, node: Node): boolean => {
      let cur: Node | null = node;
      while (cur) {
        if (cur === ancestor) return true;
        const parent: Node | null = cur.parentNode ?? null;
        if (parent) cur = parent;
        else if (typeof ShadowRoot !== 'undefined' && cur instanceof ShadowRoot)
          cur = cur.host;
        else break;
      }
      return false;
    };
    const isModalSurfaceVisible = (el: Element): boolean => {
      if (el.isConnected === false || !checkVisibility(el)) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      for (let cur: Element | null = el; cur; cur = cur.parentElement ?? null) {
        if (
          cur.hasAttribute('hidden') ||
          cur.hasAttribute('inert') ||
          cur.getAttribute('aria-hidden') === 'true'
        )
          return false;
        const style = window.getComputedStyle(cur);
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.opacity === '0'
        )
          return false;
      }
      return true;
    };
    const stackingChain = (
      el: Element,
    ): Array<{ el: Element; zIndex: number }> => {
      const chain: Array<{ el: Element; zIndex: number }> = [];
      for (
        let cur: Element | null = el;
        cur && cur !== document.documentElement;
        cur = cur.parentElement ?? null
      ) {
        if (cur === document.body) continue;
        const style = window.getComputedStyle(cur);
        const parsed = Number.parseInt(String(style.zIndex ?? ''), 10);
        if (!Number.isFinite(parsed)) continue;
        const parentStyle = cur.parentElement
          ? window.getComputedStyle(cur.parentElement)
          : null;
        const parentDisplay = String(parentStyle?.display ?? '');
        const isFlexOrGridItem =
          parentDisplay.includes('flex') || parentDisplay.includes('grid');
        const position = String(style.position ?? 'static');
        if (position !== 'static' || isFlexOrGridItem) {
          chain.push({ el: cur, zIndex: parsed });
        }
      }
      chain.reverse();
      return chain;
    };
    const compareStackingZIndex = (a: Element, b: Element): number => {
      const chainA = stackingChain(a);
      const chainB = stackingChain(b);
      let i = 0;
      while (
        i < chainA.length &&
        i < chainB.length &&
        chainA[i]!.el === chainB[i]!.el
      ) {
        i++;
      }
      const zA = i < chainA.length ? chainA[i]!.zIndex : 0;
      const zB = i < chainB.length ? chainB[i]!.zIndex : 0;
      return zA - zB;
    };
    const followsInDom = (first: Element, second: Element): boolean =>
      typeof first.compareDocumentPosition === 'function' &&
      Boolean(first.compareDocumentPosition(second) & 4);
    const isFloatingPositioned = (el: Element): boolean => {
      const pos = String(window.getComputedStyle(el).position ?? 'static');
      if (pos === 'fixed' || pos === 'absolute') return true;
      const host = el.closest(POPPER_HOST_SELECTOR);
      if (!host) return false;
      const hostPos = String(
        window.getComputedStyle(host).position ?? 'static',
      );
      return hostPos === 'fixed' || hostPos === 'absolute';
    };
    const isModalBackdropBlocking = (overlay: Element): boolean =>
      String(window.getComputedStyle(overlay).pointerEvents ?? 'auto') !==
      'none';
    const hasVisibleModalSurface = (overlay: Element): boolean => {
      if (typeof overlay.querySelectorAll !== 'function') return false;
      for (const surface of overlay.querySelectorAll(MODAL_SURFACE_SELECTOR)) {
        if (isModalSurfaceVisible(surface)) return true;
      }
      return false;
    };
    // aria-modal and overlay classes do not prove that the page is blocked:
    // Element Plus keeps aria-modal on modal-penetrable dialogs and drawers,
    // and antd on mask={false} drawers, while the page stays clickable. Hide
    // the page only when its controls cannot be hit: a few visible page
    // controls in the viewport are hit-tested, and one control the user can
    // still reach keeps the page. Without a sample the modal is kept.
    const PAGE_CONTROL_SAMPLE =
      'button,a[href],input:not([type="hidden"]),select,textarea,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[tabindex]';
    const pageControlsBlockedBy = (root: Element): boolean => {
      if (typeof document.elementFromPoint !== 'function') return true;
      const width = Number(window.innerWidth) || 0;
      const height = Number(window.innerHeight) || 0;
      if (width <= 0 || height <= 0) return true;
      let sampled = 0;
      let inspected = 0;
      for (const el of document.querySelectorAll(PAGE_CONTROL_SAMPLE)) {
        if (sampled >= 12 || ++inspected > 400) break;
        if (
          containsAcrossShadow(root, el) ||
          containsAcrossShadow(el, root) ||
          el.closest(FLOATING_LAYER_SELECTOR) ||
          el.closest(MODAL_CANDIDATE_SELECTOR)
        )
          continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) continue;
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        if (!checkVisibility(el)) continue;
        sampled++;
        const hit = document.elementFromPoint(x, y);
        if (hit && (hit === el || el.contains(hit))) return false;
      }
      return true;
    };
    const findTopActiveModal = (): {
      root: Element;
      topLayer: boolean;
    } | null => {
      const seenRoots = new Set<Element>();
      const active: Array<{ root: Element; topLayer: boolean }> = [];
      for (const candidate of document.querySelectorAll(
        MODAL_CANDIDATE_SELECTOR,
      )) {
        const tag = candidate.tagName.toLowerCase();
        if (tag === 'html' || tag === 'body' || tag === 'main') continue;
        let root: Element | null = null;
        let topLayer = false;
        if (isNativeTopLayerModal(candidate)) {
          if (!isModalSurfaceVisible(candidate)) continue;
          root = candidate;
          topLayer = true;
        } else if (isModalOverlayWrapper(candidate)) {
          if (
            !isModalSurfaceVisible(candidate) ||
            !isModalBackdropBlocking(candidate) ||
            !hasVisibleModalSurface(candidate)
          )
            continue;
          root = candidate;
        } else if (candidate.getAttribute('aria-modal') === 'true') {
          if (!isModalSurfaceVisible(candidate)) continue;
          const wrapper = candidate.closest(MODAL_OVERLAY_SELECTOR);
          if (wrapper && isModalOverlayWrapper(wrapper)) {
            if (!isModalBackdropBlocking(wrapper)) continue;
            if (isModalSurfaceVisible(wrapper)) root = wrapper;
            else continue;
          } else {
            root = candidate;
          }
        }
        if (!root || seenRoots.has(root)) continue;
        seenRoots.add(root);
        if (!topLayer && !pageControlsBlockedBy(root)) continue;
        active.push({ root, topLayer });
      }
      if (active.length === 0) return null;
      let top = active[0]!;
      for (let i = 1; i < active.length; i++) {
        const next = active[i]!;
        if (next.topLayer !== top.topLayer) {
          if (next.topLayer) top = next;
          continue;
        }
        const zDiff = compareStackingZIndex(next.root, top.root);
        if (zDiff > 0) {
          top = next;
        } else if (zDiff === 0) {
          if (
            containsAcrossShadow(top.root, next.root) ||
            followsInDom(top.root, next.root)
          ) {
            top = next;
          }
        }
      }
      return top;
    };
    const collectAllowedModalRoots = (modal: {
      root: Element;
      topLayer: boolean;
    }): Element[] => {
      const floating: Element[] = [];
      if (modal.topLayer) {
        for (const el of document.querySelectorAll('[popover]')) {
          if (
            !matchesSafe(el, ':popover-open') ||
            containsAcrossShadow(modal.root, el) ||
            containsAcrossShadow(el, modal.root) ||
            !isModalSurfaceVisible(el)
          )
            continue;
          floating.push(el);
        }
      } else {
        for (const el of document.querySelectorAll(FLOATING_LAYER_SELECTOR)) {
          if (
            !matchesSafe(el, FLOATING_LAYER_SELECTOR) ||
            containsAcrossShadow(modal.root, el) ||
            containsAcrossShadow(el, modal.root) ||
            !isModalSurfaceVisible(el) ||
            !isFloatingPositioned(el)
          )
            continue;
          const zDiff = compareStackingZIndex(el, modal.root);
          if (zDiff > 0 || (zDiff === 0 && followsInDom(modal.root, el))) {
            floating.push(el);
          }
        }
      }
      const dedupedFloating = floating.filter(
        (candidate) =>
          !floating.some(
            (other) =>
              other !== candidate && containsAcrossShadow(other, candidate),
          ),
      );
      return [modal.root, ...dedupedFloating];
    };
    const activeModal = findTopActiveModal();
    const allowedModalRoots = activeModal
      ? collectAllowedModalRoots(activeModal)
      : null;
    const modalBlocksSubframes = Boolean(
      allowedModalRoots &&
      !allowedModalRoots.some(
        (root) =>
          root.tagName.toLowerCase() === 'iframe' ||
          (typeof root.querySelector === 'function' &&
            root.querySelector('iframe') !== null),
      ),
    );
    let scanned = 0;
    // Keyboard focus. `document.activeElement` names the shadow host, so an
    // input inside an open shadow root needs one more hop; a same-origin child
    // frame resolves this in its own document, so each frame reports its own
    // focus and only the frame that really has it marks a node.
    const deepActiveElement = (): Element | null => {
      let active: Element | null = document.activeElement;
      while (active?.shadowRoot?.activeElement)
        active = active.shadowRoot.activeElement;
      return active;
    };
    const focusedElement = deepActiveElement();
    const pageLevelFocus =
      !focusedElement ||
      focusedElement === document.body ||
      focusedElement === document.documentElement ||
      ['body', 'html'].includes(focusedElement.tagName.toLowerCase());
    // Default submitters use same-tree DOM order, not form.elements (which
    // omits image inputs). A scanned prefix can prove the first submitter,
    // but only a complete scan can prove absence or a lone blocking field.
    const formControls = new Map<
      HTMLFormElement,
      {
        blockers: number;
        first?: {
          element: Element;
          nodeId?: string;
          implicitPostOnly?: true;
        };
      }
    >();
    const PRIVATE_CONTROL =
      '[data-sensitive="true"],[autocomplete="current-password"],[autocomplete="new-password"],input[type="password" i],input[type="hidden" i]';
    const closestSafe = (el: Element | null, css: string): Element | null => {
      if (!el || typeof el.closest !== 'function') return null;
      try {
        return el.closest(css);
      } catch {
        return null;
      }
    };
    const isDropdownSelectSurface = (el: Element): boolean =>
      el.tagName.toLowerCase() === 'select' ||
      el.getAttribute('role') === 'combobox' ||
      Boolean(closestSafe(el, DROPDOWN_SELECT_SURFACE_SELECTOR));
    const hasDropdownReferences = (el: Element): boolean =>
      Boolean(
        (el.getAttribute('aria-controls') || '').trim() ||
        (el.getAttribute('aria-owns') || '').trim(),
      );
    const isSensitiveDropdownCaption = (el: Element): boolean => {
      if (
        el.getAttribute('data-sensitive') === 'true' ||
        matchesSafe(el, PRIVATE_CONTROL) ||
        Boolean(closestSafe(el, PRIVATE_CONTROL))
      ) {
        return true;
      }
      try {
        return Boolean(el.querySelector(PRIVATE_CONTROL));
      } catch {
        return true;
      }
    };
    const getClassTokens = (el: Element | null): string[] => {
      if (!el) return [];
      const list = Array.from(el.classList ?? []);
      if (list.length > 0) return list;
      const attr =
        typeof el.getAttribute === 'function' ? el.getAttribute('class') : null;
      return attr ? attr.split(/\s+/).filter(Boolean) : [];
    };
    const ownProp = (object: unknown, key: string): unknown => {
      if (!object || typeof object !== 'object') return undefined;
      try {
        const descriptor = Object.getOwnPropertyDescriptor(object, key);
        return descriptor && 'value' in descriptor
          ? descriptor.value
          : undefined;
      } catch {
        return undefined;
      }
    };
    const isInAllowedModalRoots = (el: Element): boolean =>
      Boolean(
        allowedModalRoots?.some((modalRoot) =>
          containsAcrossShadow(modalRoot, el),
        ),
      );
    const isSortDecorationElement = (el: Element, header: Element): boolean => {
      for (
        let cur: Element | null = el;
        cur && cur !== header;
        cur = cur.parentElement ?? null
      ) {
        for (const cls of getClassTokens(cur)) {
          if (
            cls === 'sort-caret' ||
            cls === 'caret-wrapper' ||
            cls === 'ant-table-column-sorter' ||
            cls.startsWith('ant-table-column-sorter-') ||
            cls === 'vxe-cell--sort' ||
            cls === 'vxe-sort--asc-btn' ||
            cls === 'vxe-sort--desc-btn'
          ) {
            return true;
          }
        }
      }
      return false;
    };
    const extractColumnSortState = (
      header: Element | null,
    ): '排序：升序' | '排序：降序' | '排序：默认' | undefined => {
      if (!header) return undefined;
      if (
        matchesSafe(header, PRIVATE_CONTROL) ||
        closestSafe(header, PRIVATE_CONTROL) ||
        (typeof header.querySelector === 'function' &&
          header.querySelector(PRIVATE_CONTROL))
      ) {
        return undefined;
      }
      const ariaSort = (
        typeof header.getAttribute === 'function'
          ? (header.getAttribute('aria-sort') ?? '')
          : ''
      )
        .trim()
        .toLowerCase();
      if (ariaSort === 'ascending') return '排序：升序';
      if (ariaSort === 'descending') return '排序：降序';

      const headerClasses = new Set(getClassTokens(header));
      if (headerClasses.has('ascending') || headerClasses.has('is-ascending')) {
        return '排序：升序';
      }
      if (
        headerClasses.has('descending') ||
        headerClasses.has('is-descending')
      ) {
        return '排序：降序';
      }

      const findOwned = (css: string): Element | null => {
        if (typeof header.querySelectorAll !== 'function') return null;
        try {
          for (const item of header.querySelectorAll(css)) {
            if (closestSafe(item, 'th,[role="columnheader"]') === header) {
              return item;
            }
          }
        } catch {
          return null;
        }
        return null;
      };
      if (
        findOwned(
          '.ant-table-column-sorter-up.active,.vxe-sort--asc-btn.sort--active,[aria-sort="ascending"]',
        )
      ) {
        return '排序：升序';
      }
      if (
        findOwned(
          '.ant-table-column-sorter-down.active,.vxe-sort--desc-btn.sort--active,[aria-sort="descending"]',
        )
      ) {
        return '排序：降序';
      }

      const hasAriaSortAttr =
        typeof header.hasAttribute === 'function' &&
        header.hasAttribute('aria-sort');
      if (
        hasAriaSortAttr ||
        headerClasses.has('is-sortable') ||
        headerClasses.has('sortable') ||
        headerClasses.has('ant-table-column-has-sorters') ||
        headerClasses.has('ant-table-column-sort') ||
        headerClasses.has('is--sortable') ||
        findOwned(
          '.caret-wrapper,.ant-table-column-sorter,.vxe-cell--sort,[aria-sort]',
        ) !== null
      ) {
        return '排序：默认';
      }
      return undefined;
    };

    // ---- Pure-icon clickable buttons (strict allowlist + 5 guardrails) ---
    const MAX_CLICKABLE_ICON_NODES = 40;
    const ICON_WHITELIST: Record<string, string> = {
      search: '搜索',
      find: '搜索',
      magnifier: '搜索',
      clear: '清除',
      'circle-close': '清除',
      'close-circle': '清除',
      refresh: '刷新',
      'refresh-right': '刷新',
      'refresh-left': '刷新',
      reload: '刷新',
      sync: '刷新',
      filter: '筛选',
      funnel: '筛选',
      close: '关闭',
      'dialog-close': '关闭',
      'modal-close': '关闭',
    };
    const FORBIDDEN_ICON_CLASSES = new Set([
      'sort-caret',
      'caret-wrapper',
      'el-select__caret',
      'el-cascader__arrow',
      'el-input__validateicon',
      'el-tag__close',
    ]);
    const EXPLICIT_ICON_CLASSES = new Set([
      'el-input__clear',
      'ant-input-clear-icon',
      'ant-input-search-icon',
      'el-dialog__close',
      'dialog__close',
      'modal-close',
      'ant-modal-close',
      'ant-modal-close-icon',
      'el-drawer__close',
      'el-message-box__close',
    ]);
    const KNOWN_INTERACTIVE_ICON_CLASSES = new Set([
      'el-input__clear',
      'ant-input-clear-icon',
      'ant-input-search-icon',
      'el-dialog__close',
      'dialog__close',
      'modal-close',
      'ant-modal-close',
      'ant-modal-close-icon',
      'el-drawer__close',
      'el-message-box__close',
    ]);
    const INPUT_AFFIX_CONTAINER_SELECTOR =
      '.el-input__suffix,.el-input__prefix,.el-input-group__append,.suffix-box,.prefix-box,.ant-input-suffix,.ant-input-prefix,.ant-input-search-icon,.ant-input-clear-icon,.el-input__clear';
    const INPUT_AFFIX_SLOT_CLASSES = new Set([
      'el-input__suffix',
      'el-input__suffix-inner',
      'el-input__prefix',
      'el-input__prefix-inner',
      'ant-input-suffix',
      'ant-input-prefix',
    ]);
    const EXISTING_INTERACTIVE_ROLES = new Set([
      'button',
      'link',
      'menuitem',
      'menuitemcheckbox',
      'menuitemradio',
      'tab',
      'checkbox',
      'radio',
      'combobox',
      'switch',
    ]);
    const SVG_SHAPE_TAGS = new Set([
      'path',
      'g',
      'circle',
      'rect',
      'line',
      'polygon',
      'polyline',
      'ellipse',
      'defs',
      'clippath',
      'mask',
      'lineargradient',
      'radialgradient',
      'stop',
      'title',
      'desc',
    ]);
    const CLASS_ICON_PREFIX =
      /^(?:fc-icon|el-icon|anticon|ep-icon|svg-icon|i-ep|icon|ico)[-_]/i;
    const CLASS_ICON_SUFFIX =
      /^(?:search|find|magnifier|clear|circle-close|close-circle|refresh|refresh-right|refresh-left|reload|sync|filter|funnel|close)[-_]icon$/i;
    const isForbiddenIconToken = (raw: string): boolean => {
      const lower = raw
        .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
        .toLowerCase()
        .replace(/_/g, '-');
      return (
        /^(?:(?:el|fc|ant|icon|ico|svg-icon)-)?arrow(?:-|$)/i.test(lower) ||
        /(?:^|-)arrow-(?:up|down|left|right)$/i.test(lower) ||
        /(?:^|-)(?:delete|trash|remove|reset)(?:-|$)/i.test(lower)
      );
    };
    const isForbiddenIconElement = (el: Element): boolean => {
      for (const cls of getClassTokens(el)) {
        const lower = cls.toLowerCase();
        if (FORBIDDEN_ICON_CLASSES.has(lower)) return true;
        if (isForbiddenIconToken(cls)) return true;
      }
      const dataIcon =
        typeof el.getAttribute === 'function'
          ? (el.getAttribute('data-icon') ?? '')
          : '';
      if (dataIcon && isForbiddenIconToken(dataIcon)) return true;
      return false;
    };
    const normalizeIconTokenToName = (raw: string): string | null => {
      if (!raw) return null;
      const trimmed = raw.trim();
      if (!trimmed || trimmed.length > 80) return null;
      const lowerRaw = trimmed.toLowerCase();
      if (
        lowerRaw === 'el-input__clear' ||
        lowerRaw === 'ant-input-clear-icon'
      ) {
        return '清除';
      }
      if (lowerRaw === 'ant-input-search-icon') {
        return '搜索';
      }
      if (
        lowerRaw === 'dialog__close' ||
        lowerRaw.endsWith('-dialog__close') ||
        lowerRaw === 'el-dialog__close' ||
        lowerRaw === 'modal-close' ||
        lowerRaw.endsWith('-modal-close') ||
        lowerRaw === 'ant-modal-close' ||
        lowerRaw === 'ant-modal-close-icon' ||
        lowerRaw === 'el-drawer__close' ||
        lowerRaw === 'el-message-box__close'
      ) {
        return '关闭';
      }
      if (isForbiddenIconToken(trimmed)) return null;
      let token = trimmed
        .replace(/\.svg$/iu, '')
        .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
        .toLowerCase()
        .replace(/_/g, '-');
      token = token.replace(
        /^(?:fc-icon|el-icon|anticon|ep-icon|svg-icon|i-ep|icon|ico)-/,
        '',
      );
      if (ICON_WHITELIST[token]) return ICON_WHITELIST[token]!;
      const stripped = token.replace(
        /-(?:outlined|filled|two-tone|line|fill|o|icon)$/,
        '',
      );
      return ICON_WHITELIST[stripped] ?? null;
    };
    const extractUseHrefToken = (el: Element): string => {
      const raw =
        (typeof el.getAttribute === 'function'
          ? el.getAttribute('href') || el.getAttribute('xlink:href')
          : '') || '';
      if (!raw) return '';
      const hashIdx = raw.lastIndexOf('#');
      const fragment = hashIdx >= 0 ? raw.slice(hashIdx + 1) : raw;
      return fragment.split(/[\s/?]/)[0] ?? '';
    };
    const extractVueIconComponentName = (el: Element): string => {
      const tag = el.tagName.toLowerCase();
      if (tag !== 'svg' && tag !== 'i' && tag !== 'el-icon' && tag !== 'span') {
        return '';
      }
      const vnodeComp = ownProp(ownProp(el, '__vnode'), 'component');
      const parentComp = ownProp(el, '__vueParentComponent');
      for (const comp of [vnodeComp, parentComp]) {
        if (!comp || typeof comp !== 'object') continue;
        const subEl = ownProp(ownProp(comp, 'subTree'), 'el');
        const vnodeEl = ownProp(ownProp(comp, 'vnode'), 'el');
        if (
          subEl !== el &&
          vnodeEl !== el &&
          !(subEl === undefined && vnodeEl === undefined && tag === 'svg')
        ) {
          continue;
        }
        const typeObj = ownProp(comp, 'type');
        const name = String(
          ownProp(typeObj, 'name') ?? ownProp(typeObj, '__name') ?? '',
        ).trim();
        if (name) return name;
      }
      const vue2 = ownProp(el, '__vue__');
      if (vue2 && typeof vue2 === 'object') {
        const vmEl = ownProp(vue2, '$el');
        if (vmEl === undefined || vmEl === el) {
          const opts = ownProp(vue2, '$options');
          const name = String(
            ownProp(opts, 'name') ?? ownProp(opts, '_componentTag') ?? '',
          ).trim();
          if (name) return name;
        }
      }
      return '';
    };
    const deriveIconButtonName = (el: Element): string | null => {
      if (isForbiddenIconElement(el)) return null;
      for (const cls of getClassTokens(el)) {
        const lower = cls.toLowerCase();
        if (
          EXPLICIT_ICON_CLASSES.has(lower) ||
          lower.endsWith('dialog__close') ||
          lower.endsWith('-modal-close') ||
          CLASS_ICON_PREFIX.test(cls) ||
          CLASS_ICON_SUFFIX.test(cls)
        ) {
          const mapped = normalizeIconTokenToName(cls);
          if (mapped) return mapped;
        }
      }
      const dataIcon =
        typeof el.getAttribute === 'function'
          ? (el.getAttribute('data-icon') ?? '')
          : '';
      if (dataIcon) {
        const mapped = normalizeIconTokenToName(dataIcon);
        if (mapped) return mapped;
      }
      const tag = el.tagName.toLowerCase();
      if (tag === 'use') {
        const mapped = normalizeIconTokenToName(extractUseHrefToken(el));
        if (mapped) return mapped;
      } else if (tag === 'svg' && typeof el.querySelector === 'function') {
        const useEl = el.querySelector('use');
        if (useEl) {
          const mapped = normalizeIconTokenToName(extractUseHrefToken(useEl));
          if (mapped) return mapped;
        }
      }
      const compName = extractVueIconComponentName(el);
      if (compName) {
        const mapped = normalizeIconTokenToName(compName);
        if (mapped) return mapped;
      }
      return null;
    };
    const isExistingInteractiveControl = (el: Element): boolean => {
      const tag = el.tagName.toLowerCase();
      if (
        tag === 'button' ||
        tag === 'input' ||
        tag === 'select' ||
        tag === 'textarea' ||
        tag === 'summary' ||
        (tag === 'a' &&
          typeof el.hasAttribute === 'function' &&
          el.hasAttribute('href'))
      ) {
        return true;
      }
      const role = (
        typeof el.getAttribute === 'function'
          ? (el.getAttribute('role') ?? '')
          : ''
      )
        .trim()
        .toLowerCase();
      if (EXISTING_INTERACTIVE_ROLES.has(role)) return true;
      const tabIndex =
        typeof el.getAttribute === 'function'
          ? el.getAttribute('tabindex')
          : null;
      if (tabIndex !== null && tabIndex.trim() !== '-1') return true;
      for (const cls of getClassTokens(el)) {
        if (
          cls === 'el-select' ||
          cls === 'el-select-v2' ||
          cls === 'el-cascader' ||
          cls === 'ant-select'
        ) {
          return true;
        }
      }
      return false;
    };
    const hasExistingInteractiveAncestor = (el: Element): boolean => {
      for (
        let cur: Element | null = el;
        cur && cur !== document.documentElement;
        cur = cur.parentElement ?? null
      ) {
        if (isExistingInteractiveControl(cur)) return true;
      }
      return false;
    };
    const isAlreadyCapturedNonImgControl = (el: Element): boolean => {
      if (isExistingInteractiveControl(el)) return true;
      if (!matchesSafe(el, selector)) return false;
      if (
        typeof el.hasAttribute === 'function' &&
        (el.hasAttribute('data-testid') ||
          el.hasAttribute('data-test') ||
          el.hasAttribute('tabindex'))
      ) {
        return true;
      }
      const role = (
        typeof el.getAttribute === 'function'
          ? (el.getAttribute('role') ?? '')
          : ''
      )
        .trim()
        .toLowerCase();
      if (role === 'img' || role === 'presentation' || role === 'none') {
        const tag = el.tagName.toLowerCase();
        return !['span', 'i', 'div', 'svg', 'el-icon', 'em', 'b'].includes(tag);
      }
      return true;
    };
    const hasVisibleReadableText = (el: Element): boolean => {
      const stripped = (el.textContent || '')
        .replace(/\p{Co}/gu, '')
        .replace(/[\u200B-\u200D\uFEFF]/gu, '')
        .replace(/\s+/gu, ' ')
        .trim();
      if (!stripped) return false;
      if (/[\p{L}\p{N}]/u.test(stripped)) return true;
      return Array.from(stripped).length > 2;
    };
    const isKnownInteractiveIconClass = (el: Element): boolean => {
      for (const cls of getClassTokens(el)) {
        const lower = cls.toLowerCase();
        if (
          KNOWN_INTERACTIVE_ICON_CLASSES.has(lower) ||
          lower.endsWith('dialog__close') ||
          lower.endsWith('-modal-close')
        ) {
          return true;
        }
      }
      return false;
    };
    const hasDirectClickBinding = (el: Element): boolean => {
      if (typeof (el as { onclick?: unknown }).onclick === 'function') {
        return true;
      }
      if (typeof el.hasAttribute === 'function' && el.hasAttribute('onclick')) {
        return true;
      }
      const vei = ownProp(el, '_vei');
      if (vei && typeof vei === 'object') {
        for (const key of Object.keys(vei)) {
          if (/^onClick(?:Capture|Once|Passive)?$/.test(key)) {
            const handler = ownProp(vei, key);
            if (
              typeof handler === 'function' ||
              (handler &&
                typeof handler === 'object' &&
                typeof ownProp(handler, 'value') === 'function')
            ) {
              return true;
            }
          }
        }
      }
      const vnodeProps = ownProp(ownProp(el, '__vnode'), 'props');
      if (vnodeProps && typeof vnodeProps === 'object') {
        const onClick = ownProp(vnodeProps, 'onClick');
        if (typeof onClick === 'function' || Array.isArray(onClick)) {
          return true;
        }
      }
      const vue2 = ownProp(el, '__vue__');
      if (vue2 && typeof vue2 === 'object') {
        const vmEl = ownProp(vue2, '$el');
        if (vmEl === undefined || vmEl === el) {
          const clickListener = ownProp(ownProp(vue2, '$listeners'), 'click');
          if (
            typeof clickListener === 'function' ||
            Array.isArray(clickListener)
          ) {
            return true;
          }
          const vnodeData = ownProp(ownProp(vue2, '$vnode'), 'data');
          const onClick = ownProp(ownProp(vnodeData, 'on'), 'click');
          const nativeClick = ownProp(ownProp(vnodeData, 'nativeOn'), 'click');
          if (
            typeof onClick === 'function' ||
            Array.isArray(onClick) ||
            typeof nativeClick === 'function' ||
            Array.isArray(nativeClick)
          ) {
            return true;
          }
        }
      }
      try {
        for (const key of Object.keys(el)) {
          if (
            key.startsWith('__reactProps$') ||
            key.startsWith('__reactEventHandlers$')
          ) {
            const props = ownProp(el, key);
            if (typeof ownProp(props, 'onClick') === 'function') {
              return true;
            }
          }
        }
      } catch {
        // Ignore exotic host objects
      }
      return false;
    };
    const isPrivateIconSubtree = (el: Element): boolean =>
      matchesSafe(el, PRIVATE_CONTROL) ||
      Boolean(closestSafe(el, PRIVATE_CONTROL)) ||
      Boolean(
        typeof el.querySelector === 'function' &&
        el.querySelector(PRIVATE_CONTROL),
      );
    const hasBlockingSiblingOrControl = (
      container: Element,
      anchor: Element,
    ): boolean => {
      if (typeof container.querySelectorAll !== 'function') return false;
      let checked = 0;
      for (const desc of container.querySelectorAll('*')) {
        if (desc === anchor) continue;
        const dTag = desc.tagName.toLowerCase();
        if (SVG_SHAPE_TAGS.has(dTag)) continue;
        if (
          containsAcrossShadow(anchor, desc) ||
          containsAcrossShadow(desc, anchor)
        ) {
          continue;
        }
        if (++checked > 30) return true;
        if (isExistingInteractiveControl(desc)) return true;
        if (isForbiddenIconElement(desc)) return true;
        if (deriveIconButtonName(desc) !== null) return true;
      }
      return false;
    };
    const claimedIconSurfaces = new Set<Element>();
    const isInsideElementSet = (
      el: Element,
      surfaceSet: Set<Element>,
    ): boolean => {
      if (surfaceSet.size === 0) return false;
      for (
        let cur: Element | null = el;
        cur && cur !== document.documentElement;
        cur = cur.parentElement ?? null
      ) {
        if (surfaceSet.has(cur)) return true;
      }
      return false;
    };
    const resolveClickableIconSurface = (
      rawEl: Element,
    ): { surface: Element; isAffix: boolean } | null => {
      const anchor =
        rawEl.tagName.toLowerCase() === 'use'
          ? (closestSafe(rawEl, 'svg') ?? rawEl)
          : rawEl;
      if (isInsideElementSet(anchor, claimedIconSurfaces)) return null;
      if (isPrivateIconSubtree(anchor)) return null;
      if (hasExistingInteractiveAncestor(anchor)) return null;
      // Reject if anchor or immediate icon wrappers carry a forbidden icon class
      for (
        let check: Element | null = anchor, d = 0;
        check && d <= 2;
        d++, check = check.parentElement ?? null
      ) {
        if (isForbiddenIconElement(check)) return null;
      }
      const anchorStyle = window.getComputedStyle(anchor);
      if (
        anchorStyle.display === 'none' ||
        anchorStyle.visibility === 'hidden' ||
        anchorStyle.opacity === '0'
      ) {
        return null;
      }

      let bestSurface: Element | null = null;
      let bestHasDirectBinding = false;
      let bestHasKnownClass = false;
      for (
        let cur: Element | null = anchor, depth = 0;
        cur && depth <= 2;
        depth++, cur = cur.parentElement ?? null
      ) {
        if (
          cur === document.body ||
          cur === document.documentElement ||
          isStructural(cur)
        ) {
          break;
        }
        if (allowedModalRoots && !isInAllowedModalRoots(cur)) break;
        if (isPrivateIconSubtree(cur)) break;
        if (isAlreadyCapturedNonImgControl(cur)) break;
        if (hasVisibleReadableText(cur)) break;
        if (hasBlockingSiblingOrControl(cur, anchor)) break;

        const directBinding = hasDirectClickBinding(cur);
        const knownClass = isKnownInteractiveIconClass(cur);
        const isAffixSlot = getClassTokens(cur).some((cls) =>
          INPUT_AFFIX_SLOT_CLASSES.has(cls),
        );
        if (depth > 0 && bestSurface) {
          if (bestHasDirectBinding && !directBinding) break;
          if (isAffixSlot && !directBinding) break;
        }
        const style = window.getComputedStyle(cur);
        const pointerOk = String(style.pointerEvents ?? 'auto') !== 'none';
        const visibleOk =
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          style.opacity !== '0' &&
          checkVisibility(cur);
        const rect = cur.getBoundingClientRect();
        const sizeOk =
          rect.width > 0 &&
          rect.height > 0 &&
          rect.width <= 120 &&
          rect.height <= 120;
        const pointerCursor = String(style.cursor ?? '') === 'pointer';
        const clickable =
          pointerOk && (directBinding || knownClass || pointerCursor);
        if (visibleOk && sizeOk && clickable) {
          bestSurface = cur;
          bestHasDirectBinding = directBinding;
          bestHasKnownClass = knownClass;
        }
      }
      if (!bestSurface) return null;
      if (isInsideElementSet(bestSurface, claimedIconSurfaces)) return null;
      const isAffix =
        matchesSafe(bestSurface, INPUT_AFFIX_CONTAINER_SELECTOR) ||
        Boolean(closestSafe(bestSurface, INPUT_AFFIX_CONTAINER_SELECTOR)) ||
        matchesSafe(anchor, INPUT_AFFIX_CONTAINER_SELECTOR) ||
        Boolean(closestSafe(anchor, INPUT_AFFIX_CONTAINER_SELECTOR));
      // Avoid emitting a redundant icon button when the icon merely inherited
      // `cursor: pointer` from an immediate text-bearing clickable container
      // (e.g. `<div style="cursor:pointer"><i class="el-icon-refresh"></i>刷新</div>`).
      if (
        !bestHasDirectBinding &&
        !bestHasKnownClass &&
        !isAffix &&
        bestSurface.parentElement &&
        hasVisibleReadableText(bestSurface.parentElement) &&
        String(
          window.getComputedStyle(bestSurface.parentElement).cursor ?? '',
        ) === 'pointer'
      ) {
        return null;
      }
      return { surface: bestSurface, isAffix };
    };
    const elementOrder = new Map<Element, number>();
    const affixIconCandidates: Array<{
      surface: Element;
      name: string;
      isAffix: boolean;
      order: number;
    }> = [];
    const generalIconCandidates: Array<{
      surface: Element;
      name: string;
      isAffix: boolean;
      order: number;
    }> = [];
    const DETAIL_VALUE =
      'dd,.el-descriptions__content,.ant-descriptions-item-content';
    const credential = new RegExp(credentialPattern, 'iu');
    const privateDetails = new Set<Element>();
    const detailContainers = new Set<Element>();
    const visitElement = (el: Element, root: Document | ShadowRoot): void => {
      if (scanned++ >= MAX_SCAN || elements.length >= MAX_CONTROLS) return;
      // A split credential also appears in table cells and container captions.
      // Mask it before collecting the parallel views of this DOM.
      if (
        el.matches(DETAIL_VALUE) &&
        credential.test(`${el.previousElementSibling?.textContent?.trim()}:`)
      ) {
        privateDetails.add(el);
        for (
          let parent = el.parentElement;
          parent && !detailContainers.has(parent);
          parent = parent.parentElement
        )
          detailContainers.add(parent);
      }
      const orderSeq = scanned;
      const id = el.getAttribute('id');
      if (id) {
        if (dropdownElementsById.has(id)) dropdownDuplicateIds.add(id);
        else dropdownElementsById.set(id, el);
      }
      if (matchesSafe(el, DROPDOWN_MENU_ROOT_SELECTOR))
        dropdownMenuRoots.push(el);
      if (matchesSafe(el, DROPDOWN_MENU_ITEM_SELECTOR))
        dropdownMenuItems.push(el);
      const popup = (el.getAttribute('aria-haspopup') || '').toLowerCase();
      const triggerClass = matchesSafe(el, DROPDOWN_TRIGGER_CLASS_SELECTOR);
      const references = hasDropdownReferences(el);
      if (
        (popup === 'menu' || popup === 'true' || triggerClass || references) &&
        !isDropdownSelectSurface(el)
      ) {
        if (popup === 'menu' || popup === 'true' || triggerClass)
          dropdownTriggers.push(el);
        if (references) dropdownReferenceTriggers.push(el);
      }
      if (
        el.matches(selector) ||
        (el.matches(elOpt) &&
          !el.closest('.ant-select-dropdown-hidden') &&
          checkVisibility(el))
      ) {
        elements.push(el);
        elementOrder.set(el, orderSeq);
        const submitter = isNativeSubmitter(el);
        const blocker =
          el instanceof HTMLInputElement &&
          BLOCKS_IMPLICIT_SUBMISSION.has(el.type);
        if (submitter || blocker) {
          const form = el.form;
          if (form && Element.prototype.getRootNode.call(form) === root) {
            const controls = formControls.get(form) ?? { blockers: 0 };
            if (submitter && !controls.first) controls.first = { element: el };
            if (blocker) controls.blockers++;
            formControls.set(form, controls);
          }
        }
      } else if (
        !el.matches('script,style,noscript,template') &&
        directText(el).length > 0 &&
        checkVisibility(el)
      ) {
        const rect = el.getBoundingClientRect();
        // Zero-size text is not readable, so it is not a candidate either.
        if (rect.width > 0 && rect.height > 0) {
          if (textCandidates.length < MAX_TEXT_CANDIDATES)
            textCandidates.push({ el, rect });
          else textCandidateOverflow = true;
        }
      }
      if (!isInsideElementSet(el, claimedIconSurfaces)) {
        const iconName = deriveIconButtonName(el);
        if (iconName) {
          const resolvedIcon = resolveClickableIconSurface(el);
          if (resolvedIcon) {
            const alreadyOwnsDescendant = Array.from(claimedIconSurfaces).some(
              (existing) =>
                containsAcrossShadow(resolvedIcon.surface, existing),
            );
            if (!alreadyOwnsDescendant) {
              claimedIconSurfaces.add(resolvedIcon.surface);
              const entry = {
                surface: resolvedIcon.surface,
                name: iconName,
                isAffix: resolvedIcon.isAffix,
                order: elementOrder.get(resolvedIcon.surface) ?? orderSeq,
              };
              if (resolvedIcon.isAffix) {
                if (affixIconCandidates.length < MAX_CLICKABLE_ICON_NODES) {
                  affixIconCandidates.push(entry);
                }
              } else if (
                generalIconCandidates.length < MAX_CLICKABLE_ICON_NODES
              ) {
                generalIconCandidates.push(entry);
              }
            }
          }
        }
      }
      if (el.shadowRoot) scan(el.shadowRoot);
    };
    const scan = (root: Document | ShadowRoot | Element): void => {
      if (scanned >= MAX_SCAN || elements.length >= MAX_CONTROLS) return;
      const isElementRoot = root instanceof Element;
      const treeRoot = isElementRoot
        ? (Element.prototype.getRootNode.call(root) as Document | ShadowRoot)
        : root;
      if (isElementRoot) visitElement(root, treeRoot);
      if (typeof root.querySelectorAll !== 'function') return;
      for (const el of root.querySelectorAll('*')) {
        if (scanned >= MAX_SCAN || elements.length >= MAX_CONTROLS) return;
        visitElement(el, treeRoot);
      }
    };
    const BACKGROUND_TEXT_ROLES = new Set([
      'statictext',
      'paragraph',
      'label',
      'cell',
      'listitem',
      'alert',
      'status',
      'log',
      'tooltip',
    ]);
    const BACKGROUND_INTERACTIVE_SELECTOR = [
      'button',
      'a[href]',
      'input',
      'select',
      'textarea',
      'details',
      'summary',
      'canvas',
      '[tabindex]',
      ant,
      elPlus,
      elOpt,
    ].join(',');
    const isDropdownPopperTooltip = (el: Element): boolean =>
      el.getAttribute('role') === 'tooltip' &&
      (el.matches(ELEMENT_DROPDOWN_POPPER) ||
        Boolean(
          el.matches('.el-popper') &&
          el.querySelector(
            ':scope > .el-select-dropdown, :scope > .el-select-v2__popper, :scope > .el-cascader-panel',
          ),
        ));
    const isEditableElement = (el: Element): boolean => {
      if ((el as HTMLElement).isContentEditable === true) return true;
      const attr = el.getAttribute('contenteditable');
      return attr !== null && attr.toLowerCase() !== 'false';
    };
    let bgScanned = 0;
    const visitBackgroundTextElement = (el: Element): void => {
      if (isInAllowedModalRoots(el)) return;
      if (bgScanned++ >= MAX_SCAN) return;
      if (
        el.matches(selector) ||
        (el.matches(elOpt) &&
          !el.closest('.ant-select-dropdown-hidden') &&
          checkVisibility(el))
      ) {
        const explicitRole =
          el.getAttribute('role')?.trim().toLowerCase() ?? '';
        if (
          BACKGROUND_TEXT_ROLES.has(explicitRole) &&
          !el.matches(BACKGROUND_INTERACTIVE_SELECTOR) &&
          !isEditableElement(el) &&
          !isDropdownPopperTooltip(el) &&
          !el.matches(PRIVATE_CONTROL) &&
          !el.closest(PRIVATE_CONTROL) &&
          !(
            typeof el.querySelector === 'function' &&
            el.querySelector(PRIVATE_CONTROL)
          ) &&
          checkVisibility(el)
        ) {
          const fullText = (el.textContent || '').trim().replace(/\s+/g, ' ');
          if (fullText.length > 0) {
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              if (textCandidates.length < MAX_TEXT_CANDIDATES)
                textCandidates.push({
                  el,
                  rect,
                  background: true,
                  explicitRole,
                });
              else textCandidateOverflow = true;
            }
          }
        }
      } else if (
        !el.matches('script,style,noscript,template') &&
        directText(el).length > 0 &&
        checkVisibility(el)
      ) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          if (textCandidates.length < MAX_TEXT_CANDIDATES)
            textCandidates.push({ el, rect, background: true });
          else textCandidateOverflow = true;
        }
      }
      if (el.shadowRoot) scanBackgroundText(el.shadowRoot);
    };
    const scanBackgroundText = (root: Document | ShadowRoot): void => {
      if (bgScanned >= MAX_SCAN) return;
      if (typeof root.querySelectorAll !== 'function') return;
      for (const el of root.querySelectorAll('*')) {
        if (bgScanned >= MAX_SCAN) return;
        visitBackgroundTextElement(el);
      }
    };
    if (allowedModalRoots) {
      for (const root of allowedModalRoots) scan(root);
      // P23 D1: keep background non-interactive visible text in the snapshot
      // while suppressing background controls so textChanges never reports
      // background list rows/cells/copy as disappearing on modal open.
      scanBackgroundText(document);
    } else {
      scan(document);
    }
    const hitControlCap = elements.length >= MAX_CONTROLS;
    // Admit pure-icon clickable buttons with a dedicated hard cap of 40
    // (prioritizing input affix icons ahead of general clickable icons) while
    // sharing MAX_CONTROLS and preserving DOM order.
    const admittedIconMap = new Map<
      Element,
      { name: string; isAffix: boolean }
    >();
    const admittedIconSurfaceSet = new Set<Element>();
    const prioritizedIcons = [
      ...affixIconCandidates.slice(0, MAX_CLICKABLE_ICON_NODES),
      ...generalIconCandidates.slice(
        0,
        Math.max(0, MAX_CLICKABLE_ICON_NODES - affixIconCandidates.length),
      ),
    ];
    let addedIconElements = false;
    for (const item of prioritizedIcons) {
      const alreadyInElements = elementOrder.has(item.surface);
      if (!alreadyInElements && elements.length >= MAX_CONTROLS) continue;
      admittedIconMap.set(item.surface, {
        name: item.name,
        isAffix: item.isAffix,
      });
      admittedIconSurfaceSet.add(item.surface);
      if (!alreadyInElements) {
        elements.push(item.surface);
        elementOrder.set(item.surface, item.order);
        addedIconElements = true;
      }
    }
    if (addedIconElements) {
      elements.sort(
        (left, right) =>
          (elementOrder.get(left) ?? 0) - (elementOrder.get(right) ?? 0),
      );
    }
    // A focused element the selector does not cover (a contenteditable block, an
    // iframe that owns the focus) is still where Tab went: report it, marked
    // focused, instead of dropping the only focus evidence the page has. Focus
    // on body/html means "nothing in the page is focused" and marks no node.
    if (
      !pageLevelFocus &&
      focusedElement &&
      (!allowedModalRoots ||
        allowedModalRoots.some((root) =>
          containsAcrossShadow(root, focusedElement),
        )) &&
      !elements.includes(focusedElement) &&
      elements.length < MAX_CONTROLS
    )
      elements.push(focusedElement);
    const results: ExtractedNode[] = [];
    const byNodeId = new Map<string, Element>();
    const controlLabels = new Map<Element, string>();
    const nodeIdByElement = new Map<Element, string>();
    const pinnedIconNodeIds: string[] = [];
    // id referenced by a control through ARIA -> that control.
    const referenceOwner = new Map<string, Element>();

    const SINGLE_LINE_INPUT_ROLES = new Set([
      'textbox',
      'text',
      'search',
      'number',
      'email',
      'tel',
      'url',
    ]);
    const NON_TEXT_INPUT_TYPES = new Set([
      'hidden',
      'checkbox',
      'radio',
      'button',
      'submit',
      'reset',
      'image',
      'file',
    ]);
    const findOwningSingleLineInput = (
      iconEl: Element,
      isAffix: boolean,
      snapshotNodeIds?: Map<Element, string>,
      nodeByIdMap?: Map<string, ExtractedNode>,
    ): { input: HTMLInputElement; nodeId?: string } | null => {
      if (!isAffix) return null;
      const containerSelectors = [
        '.el-input__wrapper',
        '.el-input',
        '.ant-input-affix-wrapper',
        '.el-input-group,.ant-input-search,.fc-search-power',
      ];
      const containers: Element[] = [];
      for (const css of containerSelectors) {
        const found = closestSafe(iconEl, css);
        if (found && !containers.includes(found)) containers.push(found);
      }
      if (
        containers.length === 0 &&
        (hasClass(iconEl, 'suffix-box') ||
          hasClass(iconEl, 'prefix-box') ||
          closestSafe(iconEl, '.suffix-box,.prefix-box') !== null)
      ) {
        const parent = iconEl.parentElement;
        if (parent && !isStructural(parent)) containers.push(parent);
      }
      for (const container of containers) {
        if (typeof container.querySelectorAll !== 'function') continue;
        const matches: Array<{ input: HTMLInputElement; nodeId?: string }> = [];
        for (const candidate of container.querySelectorAll('input')) {
          if (!(candidate instanceof HTMLInputElement)) continue;
          const t = (candidate.type || 'text').toLowerCase();
          if (NON_TEXT_INPUT_TYPES.has(t) || t === 'password') continue;
          if (
            candidate.getAttribute('role') === 'combobox' ||
            matchesSafe(candidate, PRIVATE_CONTROL) ||
            closestSafe(candidate, PRIVATE_CONTROL)
          ) {
            continue;
          }
          if (snapshotNodeIds && nodeByIdMap) {
            const cid = snapshotNodeIds.get(candidate);
            if (!cid) continue;
            // Skip readonly inputs whose nodeId points to a promoted .el-cascader/.el-select wrapper
            if (byNodeId.get(cid) !== candidate) continue;
            const node = nodeByIdMap.get(cid);
            if (
              !node ||
              !node.visible ||
              node.isSensitive ||
              node.role === 'combobox' ||
              !SINGLE_LINE_INPUT_ROLES.has(node.role)
            ) {
              continue;
            }
            matches.push({ input: candidate, nodeId: cid });
          } else {
            if (
              candidate.readOnly &&
              closestSafe(
                candidate,
                '.el-select,.el-select-v2,.el-cascader,.ant-select',
              )
            ) {
              continue;
            }
            if (!checkVisibility(candidate)) continue;
            matches.push({ input: candidate });
          }
        }
        if (matches.length === 1) return matches[0]!;
        if (matches.length > 1) return null;
      }
      return null;
    };
    const isIconButtonEnabled = (
      iconEl: Element,
      isAffix: boolean,
    ): boolean => {
      if ((iconEl as HTMLButtonElement).disabled) return false;
      if (iconEl.getAttribute('aria-disabled') === 'true') return false;
      if (hasClass(iconEl, 'is-disabled')) return false;
      if (
        closestSafe(
          iconEl,
          '.is-disabled,.ant-input-affix-wrapper-disabled,.ant-input-disabled,[aria-disabled="true"]',
        )
      ) {
        return false;
      }
      const owning = findOwningSingleLineInput(iconEl, isAffix);
      if (owning) {
        if (
          owning.input.disabled ||
          owning.input.getAttribute('aria-disabled') === 'true' ||
          Boolean(
            closestSafe(
              owning.input,
              '.is-disabled,.ant-input-affix-wrapper-disabled,.ant-input-disabled,[aria-disabled="true"]',
            ),
          )
        ) {
          return false;
        }
      }
      return true;
    };

    const checkableSurfaces = new Map<HTMLInputElement, Element>();
    const rowCaptions = new Map<Element, () => boolean>();
    const unnamedCheckables = new Map<Element, ExtractedNode>();
    const pointerVisible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return (
        checkVisibility(el) &&
        rect.width > 0 &&
        rect.height > 0 &&
        rect.right + window.scrollX > 0 &&
        rect.bottom + window.scrollY > 0 &&
        style.pointerEvents !== 'none' &&
        style.clip === 'auto' &&
        !el.closest('[inert],.ant-select-dropdown-hidden')
      );
    };
    const surfaceFor = (input: HTMLInputElement): Element | null => {
      if (pointerVisible(input)) return input;
      if (input.closest(PRIVATE_CONTROL)) return null;
      const parent = input.parentElement;
      const candidates: Element[] = Array.from(input.labels ?? []);
      if (parent?.matches(CHECKABLE_ANY_SELECTOR) && !parent.closest('label'))
        candidates.push(parent);
      const unrelated =
        'a[href],button,select,textarea,[role="button"],[role="link"],[contenteditable="true"]';
      return (
        candidates.find(
          (surface) =>
            (!allowedModalRoots || isInAllowedModalRoots(surface)) &&
            pointerVisible(surface) &&
            !surface.closest(`${unrelated},${PRIVATE_CONTROL}`) &&
            !surface.querySelector(`${unrelated},label,${PRIVATE_CONTROL}`) &&
            Array.from(surface.querySelectorAll('input')).every(
              (other) => other === input,
            ),
        ) ?? null
      );
    };

    // Headings and description labels need the same visible, public inline
    // text as table cells, including text split across nested spans.
    const visible = (el: Element) =>
      checkVisibility(el) && el.getClientRects().length > 0;

    const rawText = (el: Element, skip?: string): string => {
      if (el.matches(PRIVATE_CONTROL) || !visible(el)) return '';
      if (privateDetails.has(el)) return '[redacted]';
      if (el.matches('.el-switch,.ant-switch,[role="switch"]')) {
        const on =
          el.matches('.is-checked,.ant-switch-checked,[aria-checked="true"]') ||
          el.querySelector('[aria-checked="true"]') !== null;
        return on ? ' 开 ' : ' 关 ';
      }
      if (el.matches('input,select,textarea,svg,script,style')) return '';
      if (skip && el.matches(skip)) return '';
      if (el.tagName === 'BR') return ' ';
      const inner = Array.from(el.childNodes)
        .map((child) =>
          child.nodeType === 3
            ? (child.nodeValue ?? '')
            : child.nodeType === 1
              ? rawText(child as Element, skip)
              : '',
        )
        .join('');
      // Inline runs (a highlighted keyword) are one word; blocks are not.
      return getComputedStyle(el).display === 'inline' ? inner : ` ${inner} `;
    };
    const textOf = (el: Element, skip?: string) =>
      rawText(el, skip).replace(/\s+/g, ' ').trim().slice(0, 10000);

    const inPrivateDetail = (el: Element) =>
      privateDetails.size > 0 &&
      privateDetails.has(el.closest(DETAIL_VALUE) ?? el);
    let nativeHeading: ExtractedNode | undefined;
    let levelOneHeading: ExtractedNode | undefined;
    let counter = 0;

    for (const el of elements) {
      if (counter >= MAX_CONTROLS) break;

      const admittedIconInfo = admittedIconMap.get(el);
      if (admittedIconInfo) {
        const rect = el.getBoundingClientRect();
        const nodeId = `${fId}_node_${counter}`.slice(0, 120);
        byNodeId.set(nodeId, el);
        nodeIdByElement.set(el, nodeId);
        pinnedIconNodeIds.push(nodeId);
        results.push({
          nodeId,
          frameId: fId,
          role: 'button',
          name: admittedIconInfo.name,
          text: '',
          ...(el === focusedElement ? { focused: true } : {}),
          ...(isSelected(el) ? { selected: true } : {}),
          visible: true,
          enabled: isIconButtonEnabled(el, admittedIconInfo.isAffix),
          bounds: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.max(0, Math.round(rect.width)),
            height: Math.max(0, Math.round(rect.height)),
          },
          isSensitive: false,
        });
        counter++;
        continue;
      }
      if (
        admittedIconSurfaceSet.size > 0 &&
        el.parentElement &&
        isInsideElementSet(el.parentElement, admittedIconSurfaceSet) &&
        !isAlreadyCapturedNonImgControl(el)
      ) {
        // Non-interactive role="img" inside an admitted clickable icon surface
        // is already represented by the outer synthetic icon button.
        continue;
      }

      const tag = el.tagName.toLowerCase();
      const inputType =
        el instanceof HTMLInputElement ? el.type.toLowerCase() : '';
      const isPassword = inputType === 'password';
      const isHiddenInput = inputType === 'hidden';
      const heading =
        el.getAttribute('role') === 'heading' ||
        (tag === 'h1' && !el.getAttribute('role'));
      const isElementDropdownPopperTooltip = isDropdownPopperTooltip(el);
      if (isElementDropdownPopperTooltip) continue;

      const promotedElTrigger =
        el instanceof HTMLInputElement &&
        el.matches('.el-input__inner') &&
        el.readOnly
          ? el.closest(
              '.el-select .select-trigger,.el-select > .el-input,.el-cascader',
            )
          : null;
      if (promotedElTrigger && nodeIdByElement.has(promotedElTrigger)) continue;

      const antSelect = el.matches(ant) ? el.closest('.ant-select') : null;
      const antField = antSelect
        ? el.querySelector<HTMLInputElement>(
            'input[role="combobox"],input.ant-select-selection-search-input',
          )
        : null;
      const elPlusControl = el.matches(elPlus)
        ? el.closest('.el-select,.el-select-v2,.el-cascader')
        : null;
      const elPlusWrapper =
        elPlusControl &&
        el.matches('.el-select__wrapper,.el-select-v2__wrapper')
          ? el
          : null;
      const elPlusField = elPlusControl
        ? elPlusWrapper
          ? el.querySelector<HTMLInputElement>(
              'input[role="combobox"],input.el-select__input,input.el-select-v2__combobox-input',
            )
          : (el.querySelector<HTMLInputElement>('input.el-input__inner') ??
            el.querySelector<HTMLInputElement>(
              'input[role="combobox"],input.el-select__input,input.el-select-v2__combobox-input',
            ))
        : null;
      const elPlusOptionItem = el.matches(elOpt);
      const elPlusHiddenInput =
        el instanceof HTMLInputElement &&
        el.matches('.el-select__input,.el-select-v2__combobox-input') &&
        Boolean(el.closest('.el-select__wrapper,.el-select-v2__wrapper'));
      // Creating a synthetic wrapper node must not re-expose the text/value
      // of a private selected label, placeholder, or other child control.
      const isSensitiveAttr =
        el.getAttribute('data-sensitive') === 'true' ||
        el.getAttribute('autocomplete') === 'current-password' ||
        el.getAttribute('autocomplete') === 'new-password' ||
        Boolean(
          (antSelect || elPlusControl || elPlusOptionItem) &&
          (el.closest(PRIVATE_CONTROL) || el.querySelector(PRIVATE_CONTROL)),
        );
      const isSensitive = isPassword || isHiddenInput || isSensitiveAttr;

      const checkable =
        el instanceof HTMLInputElement &&
        (el.type === 'checkbox' || el.type === 'radio')
          ? el
          : null;
      const surface = checkable && surfaceFor(checkable);
      if (checkable && surface) checkableSurfaces.set(checkable, surface);
      const rect = (surface ?? el).getBoundingClientRect();
      const style = window.getComputedStyle(el);
      const isVisible = checkable
        ? !!surface
        : !isHiddenInput &&
          !el.closest('.ant-select-dropdown-hidden') &&
          (!(
            heading ||
            antSelect ||
            elPlusControl ||
            elPlusOptionItem ||
            elPlusHiddenInput
          ) ||
            checkVisibility(el)) &&
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          style.opacity !== '0' &&
          rect.width > 0 &&
          rect.height > 0;

      const isEnabled =
        !(
          checkable &&
          (checkable.matches(':disabled') ||
            checkable.closest(
              '.is-disabled,.ant-checkbox-disabled,.ant-radio-disabled,[aria-disabled="true"]',
            ) ||
            surface?.closest('[aria-disabled="true"],.is-disabled'))
        ) &&
        !(el as HTMLButtonElement).disabled &&
        el.getAttribute('aria-disabled') !== 'true' &&
        !el.matches(
          '.is-disabled,.ant-select-item-option-disabled,.ant-select-dropdown-menu-item-disabled',
        ) &&
        !antSelect?.matches('.ant-select-disabled,[aria-disabled="true"]') &&
        !antField?.disabled &&
        !elPlusControl?.matches(
          '.is-disabled,.el-select-v2--disabled,[aria-disabled="true"]',
        ) &&
        !elPlusField?.disabled &&
        !elPlusField?.closest('.el-input.is-disabled,[aria-disabled="true"]');

      const role =
        el.getAttribute('role') ||
        (antSelect || elPlusControl
          ? 'combobox'
          : elPlusOptionItem
            ? el.matches('.el-cascader-node')
              ? 'menuitem'
              : 'option'
            : tag === 'a'
              ? 'link'
              : tag === 'input'
                ? inputType || 'textbox'
                : tag === 'h1'
                  ? 'heading'
                  : tag);

      const testId =
        el.getAttribute('data-testid') ||
        el.getAttribute('data-test') ||
        (elPlusControl && !elPlusWrapper && !isSensitive
          ? elPlusField?.getAttribute('data-testid') ||
            elPlusField?.getAttribute('data-test') ||
            ''
          : '');
      const explicitAriaLabel = el.getAttribute('aria-label');
      const ariaLabel =
        explicitAriaLabel ||
        (!isSensitive &&
          (antField?.getAttribute('aria-label') ||
            elPlusField?.getAttribute('aria-label'))) ||
        '';
      const fieldLabels =
        el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
          ? Array.from(el.labels ?? [])
              .map((label) => label.textContent ?? '')
              .join(' ')
              .trim()
          : elPlusField && !isSensitive
            ? Array.from(elPlusField.labels ?? [])
                .map((label) => label.textContent ?? '')
                .join(' ')
                .trim()
            : '';
      const fieldName =
        el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
          ? el.name
          : elPlusControl && !elPlusWrapper && !isSensitive
            ? (elPlusField?.name ?? '')
            : '';
      const placeholder =
        (el as HTMLInputElement).placeholder ||
        (antSelect && !isSensitive
          ? el
              .querySelector(
                '.ant-select-selection-placeholder,.ant-select-selection__placeholder',
              )
              ?.textContent?.trim()
          : '') ||
        (elPlusControl && !isSensitive
          ? elPlusWrapper
            ? el
                .querySelector(
                  '.el-select__selected-item.is-transparent,.el-select__placeholder.is-transparent,.el-select-v2__placeholder.is-transparent',
                )
                ?.textContent?.trim()
            : elPlusField?.placeholder
          : '') ||
        '';
      const titleAttr = el.getAttribute('title') || '';

      // Text and Name calculation
      let text: string;
      if (inPrivateDetail(el)) {
        text = '[redacted]';
      } else if ((heading || detailContainers.has(el)) && !isSensitive) {
        text = isVisible && !el.closest(PRIVATE_CONTROL) ? textOf(el) : '';
      } else if (!isSensitive) {
        const rawText =
          elPlusControl && !elPlusWrapper && el.querySelector('.el-popper')
            ? (el.querySelector<HTMLElement>(
                '.el-select__tags,.el-cascader__tags',
              )?.innerText ?? '')
            : antSelect || elPlusControl
              ? (el as HTMLElement).innerText
              : elPlusOptionItem
                ? (el as HTMLElement).innerText || el.textContent
                : el.textContent;
        text = (rawText || '').trim().replace(/\s+/g, ' ');
      } else {
        text = '[redacted]';
      }

      // Current content of a value-bearing control, separate from the
      // placeholder/label in `name`. A sensitive control only reveals whether
      // it holds anything, never the value itself.
      let value: string | undefined;
      if (isPassword || isHiddenInput) {
        value = (el as HTMLInputElement).value ? '[redacted]' : '';
      } else if (el instanceof HTMLSelectElement) {
        const option = el.selectedOptions[0];
        value = (option ? option.textContent || option.value : '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, VALUE_LIMIT);
      } else if (antSelect && !antSelect.matches('.ant-select-multiple')) {
        const label = Array.from(
          el.querySelectorAll<HTMLElement>(
            '.ant-select-selection-item,.ant-select-selection-selected-value',
          ),
        ).find(checkVisibility);
        value = isSensitiveAttr
          ? label
            ? '[redacted]'
            : ''
          : (label?.innerText ?? '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, VALUE_LIMIT);
      } else if (
        elPlusControl &&
        !elPlusControl.matches(
          '.is-multiple,.el-select--multiple,.el-select-v2--multiple',
        ) &&
        !elPlusControl.querySelector(
          '.is-multiple,.el-select__tags,.el-select__tags-text,.el-select-v2__tags,.el-cascader__tags,.el-select__selected-item.el-tag,[aria-multiselectable="true"]',
        )
      ) {
        if (elPlusWrapper) {
          const label = Array.from(
            el.querySelectorAll<HTMLElement>(
              '.el-select__selected-item:not(.el-select__input-wrapper),.el-select-v2__placeholder',
            ),
          ).find(
            (item) =>
              !item.classList.contains('is-transparent') &&
              !item.classList.contains('is-hidden') &&
              checkVisibility(item),
          );
          value = isSensitiveAttr
            ? label
              ? '[redacted]'
              : ''
            : (label?.innerText ?? '')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, VALUE_LIMIT);
        } else if (elPlusField) {
          const raw = elPlusField.value ?? '';
          value = isSensitiveAttr
            ? raw
              ? '[redacted]'
              : ''
            : raw.replace(/\s+/g, ' ').trim().slice(0, VALUE_LIMIT);
        }
      } else if (elPlusControl) {
        const tagContainers =
          typeof elPlusControl.querySelectorAll === 'function'
            ? Array.from(
                elPlusControl.querySelectorAll(
                  '.el-cascader__tags,.el-select__tags,.el-select-v2__tags',
                ),
              )
            : [];
        if (tagContainers.length > 0) {
          const tagLabels: string[] = [];
          const seenTagLabels = new Set<string>();
          let hasPrivateTag = false;
          for (const container of tagContainers) {
            if (!checkVisibility(container)) continue;
            for (const tagEl of container.querySelectorAll('.el-tag')) {
              if (!checkVisibility(tagEl)) continue;
              if (
                tagEl.matches(PRIVATE_CONTROL) ||
                tagEl.closest(PRIVATE_CONTROL) ||
                (typeof tagEl.querySelector === 'function' &&
                  tagEl.querySelector(PRIVATE_CONTROL))
              ) {
                hasPrivateTag = true;
                continue;
              }
              const tagText = extractElTagText(tagEl);
              if (tagText && !seenTagLabels.has(tagText)) {
                seenTagLabels.add(tagText);
                tagLabels.push(tagText);
              }
            }
          }
          if (isSensitiveAttr || hasPrivateTag) {
            if (tagLabels.length > 0 || hasPrivateTag) {
              value = '[redacted]';
            }
          } else if (tagLabels.length > 0) {
            value = tagLabels.join(', ').slice(0, VALUE_LIMIT);
          }
        }
      } else if (
        isVisible &&
        !isSensitive &&
        el instanceof HTMLInputElement &&
        INPUT_BUTTON_CAPTION_TYPES.has(inputType) &&
        checkVisibility(el) &&
        !el.closest(PRIVATE_CONTROL)
      ) {
        // The value attribute on these inputs is a rendered caption. Keep
        // it out of name/text so existing browser policy labels don't change.
        value =
          el
            .getAttribute('value')
            ?.replace(/\s+/g, ' ')
            .trim()
            .slice(0, VALUE_LIMIT) || undefined;
      } else if (
        el instanceof HTMLTextAreaElement ||
        (el instanceof HTMLInputElement && !UNREAD_VALUE_TYPES.has(inputType))
      ) {
        const raw = el.value ?? '';
        value = isSensitiveAttr
          ? raw
            ? '[redacted]'
            : ''
          : raw.replace(/\s+/g, ' ').trim().slice(0, VALUE_LIMIT);
      }

      if (value === undefined && !isSensitive) {
        const isColumnHeader =
          tag === 'th' || el.getAttribute('role') === 'columnheader';
        const isHeaderSortButton =
          !isColumnHeader &&
          !(el instanceof HTMLInputElement) &&
          !(el instanceof HTMLSelectElement) &&
          !(el instanceof HTMLTextAreaElement) &&
          !antSelect &&
          !elPlusControl &&
          (tag === 'button' || role === 'button') &&
          !closestSafe(
            el,
            '.el-table__column-filter-trigger,.ant-table-filter-trigger',
          );
        if (isColumnHeader || isHeaderSortButton) {
          const sortHeader = isColumnHeader
            ? el
            : closestSafe(el, 'th,[role="columnheader"]');
          if (
            sortHeader &&
            (isColumnHeader || !isSortDecorationElement(el, sortHeader))
          ) {
            const sortState = extractColumnSortState(sortHeader);
            if (sortState) value = sortState;
          }
        }
      }

      // A form/test name is not an accessible caption. Keep only explicit
      // pager digits, without changing the legacy name used by policy.
      const caption =
        text || (INPUT_BUTTON_CAPTION_TYPES.has(inputType) ? value : '');
      const hasAriaLabelledBy = !!el.getAttribute('aria-labelledby')?.trim();
      const ariaPage =
        isVisible &&
        !isSensitive &&
        explicitAriaLabel &&
        explicitAriaLabel.length <= 64 &&
        caption &&
        caption.length <= 24 &&
        /^[0-9]{1,12}$/.test(caption.normalize('NFKC').trim()) &&
        !hasAriaLabelledBy
          ? /^(?:page\s+([0-9]{1,12})|(?:跳转到\s*)?第\s*([0-9]{1,12})\s*页)$/i.exec(
              explicitAriaLabel.normalize('NFKC').trim(),
            )
          : null;
      const ariaPageNumber = ariaPage?.[1] ?? ariaPage?.[2];

      const canHaveActivationLabel =
        el instanceof HTMLButtonElement ||
        (el instanceof HTMLInputElement
          ? INPUT_BUTTON_CAPTION_TYPES.has(inputType) || inputType === 'image'
          : !(
              el instanceof HTMLTextAreaElement ||
              el instanceof HTMLSelectElement
            ) && ['button', 'link', 'menuitem'].includes(role));
      const safeActivationSurface =
        !isSensitive && canHaveActivationLabel && !el.closest(PRIVATE_CONTROL);
      const usableLabel = (
        label: string | null | undefined,
        max: number,
      ): label is string =>
        !!label && label.length <= max && /[\p{L}\p{N}]/u.test(label);
      const alt =
        inputType === 'image' ? el.getAttribute('alt')?.trim() : undefined;
      const titleLabel = titleAttr.trim();
      const directAria = explicitAriaLabel?.trim();
      // Keep the old preferred caption for display/read inference, and keep
      // independent label sources so a readable caption cannot hide a write.
      const activationLabel =
        safeActivationSurface && !/[\p{L}\p{N}]/u.test(caption ?? '')
          ? [hasAriaLabelledBy ? undefined : directAria, alt, titleLabel].find(
              (label): label is string => usableLabel(label, 200),
            )
          : undefined;
      const activationLabels = safeActivationSurface
        ? [directAria, alt, titleLabel]
            // Bound the DOM transfer but leave room for the full value
            // before the Node-side sanitizer clips at 200 code points.
            .filter((label): label is string => usableLabel(label, 1000))
            .filter((label) => label !== activationLabel)
        : [];
      const href = tag === 'a' ? el.getAttribute('href')?.trim() : undefined;
      const hasNavigationHref =
        !!href && href !== '#' && !/^(?!https?:)[a-z][a-z0-9+.-]*:/i.test(href);
      const rawHref =
        isVisible &&
        !isSensitive &&
        !el.closest(PRIVATE_CONTROL) &&
        hasNavigationHref &&
        !href.startsWith('#') &&
        href.length <= 4096
          ? href
          : undefined;

      // Snapshot names prefer test IDs. Keep the underlying labels private
      // so reusing a test ID cannot disguise a different field.
      if (!isSensitive) {
        controlLabels.set(
          el,
          JSON.stringify([testId, ariaLabel, fieldLabels, titleAttr]),
        );
      }
      let name =
        testId ||
        ariaLabel ||
        fieldLabels ||
        titleAttr ||
        placeholder ||
        fieldName;
      if (!name && text) {
        name = text.slice(0, 100);
      }
      const needsRowName =
        checkable && role !== 'switch' && !name && !el.closest(PRIVATE_CONTROL);
      if (!name) {
        name = `${role}_${counter}`;
      }

      // Stable nodeId. The registry keeps the exact element for later
      // identity checks; it is reachable only through a process-local handle.
      const nodeId = (
        testId ? `testid_${testId}` : `${fId}_node_${counter}`
      ).slice(0, 120);
      byNodeId.set(nodeId, el);
      nodeIdByElement.set(el, nodeId);
      if (
        elPlusControl &&
        !elPlusWrapper &&
        elPlusField?.readOnly &&
        !nodeIdByElement.has(elPlusField)
      ) {
        nodeIdByElement.set(elPlusField, nodeId);
      }
      let nativeMethod: string | undefined;
      let formActionEvidence: SnapshotNode['formActionEvidence'];
      if (isNativeSubmitter(el) && el.form && !el.matches(':disabled')) {
        nativeMethod = submitterMethod(el, el.form);
        const override = el.getAttribute('formaction');
        if (
          !isSensitive &&
          nativeMethod !== 'dialog' &&
          (nativeMethod === 'post' || override !== null)
        ) {
          // Emit only an allowlisted hint about the effective action path;
          // never retain href, form URLs, query parameters or fragments.
          const action =
            override ??
            Element.prototype.getAttribute.call(el.form, 'action') ??
            '';
          const path = action.trim().split(/[?#]/, 1)[0] ?? '';
          const segment =
            path
              .replace(/^(?:[a-z][\w+.-]*:)?\/\/[^/]+/i, '')
              .replace(/\/+$/, '')
              .split('/')
              .at(-1) ?? '';
          if (
            /^(?:save|submit|create|delete|remove|update|reset|confirm|send|publish|revoke|approve|reject|void)(?:[-_]\w+)*$/i.test(
              segment,
            )
          )
            formActionEvidence = 'write';
          else if (override !== null) formActionEvidence = 'override';
        }
        const first = formControls.get(el.form)?.first;
        if (first?.element === el && !isSensitive) {
          if (isVisible && isEnabled && checkRenderedVisibility(el)) {
            first.nodeId = nodeId;
          } else if (
            nativeMethod === 'post' &&
            formMethod(el.form) === 'post'
          ) {
            // A CSS-hidden or merely ARIA-disabled default is still activated
            // by native Enter. This is evidence on the field, never permission
            // to target that submitter directly.
            first.nodeId = nodeId;
            first.implicitPostOnly = true;
          }
        }
      }
      for (const attribute of [
        'aria-describedby',
        'aria-errormessage',
        'aria-labelledby',
      ]) {
        for (const id of (el.getAttribute(attribute) || '').split(' ')) {
          if (id && !referenceOwner.has(id)) referenceOwner.set(id, el);
        }
      }

      results.push({
        nodeId,
        frameId: fId,
        role: role.slice(0, 120),
        ...(inputType
          ? { inputType }
          : el instanceof HTMLButtonElement
            ? { inputType: el.type }
            : {}),
        ...(isVisible && isEnabled && nativeMethod === 'post'
          ? { isDangerousMutation: true }
          : {}),
        ...(nativeMethod === 'dialog'
          ? { nativeFormAction: 'dialog_submit' }
          : {}),
        name: name.slice(0, 1000),
        text: text.slice(0, TEXT_LIMIT),
        ...(ariaPageNumber ? { ariaPageNumber } : {}),
        ...(activationLabel ? { activationLabel } : {}),
        ...(activationLabels.length ? { activationLabels } : {}),
        ...(hasNavigationHref ? { hasNavigationHref: true } : {}),
        ...(rawHref ? { rawHref } : {}),
        ...(formActionEvidence ? { formActionEvidence } : {}),
        ...(value !== undefined ? { value } : {}),
        // The control's own hint stays a separate field: a rendered validation
        // message often repeats the placeholder text word for word.
        ...(placeholder
          ? { placeholder: placeholder.slice(0, VALUE_LIMIT) }
          : {}),
        // :invalid also matches untouched required fields. :user-invalid
        // reflects interactive validation without exposing validationMessage.
        ...(el.getAttribute('aria-invalid') === 'true' ||
        matchesSafe(el, ':is(input,textarea,select):user-invalid')
          ? { invalid: true }
          : {}),
        ...(el === focusedElement ||
        (elPlusControl &&
          !elPlusWrapper &&
          elPlusField?.readOnly &&
          elPlusField === focusedElement)
          ? { focused: true }
          : {}),
        ...(isSelected(el) ? { selected: true } : {}),
        visible: isVisible,
        enabled: isEnabled,
        bounds: {
          left: Math.round(rect.left),
          top: Math.round(rect.top),
          width: Math.max(0, Math.round(rect.width)),
          height: Math.max(0, Math.round(rect.height)),
        },
        isSensitive,
      });
      if (needsRowName) unnamedCheckables.set(el, results.at(-1)!);
      if (heading && isVisible && !isSensitive && text) {
        if (tag === 'h1') nativeHeading ??= results.at(-1);
        else if (el.getAttribute('aria-level') === '1')
          levelOneHeading ??= results.at(-1);
      }

      counter++;
    }

    // Disambiguate the main heading without changing DOM order or node IDs.
    const primaryHeading = nativeHeading ?? levelOneHeading;
    if (
      primaryHeading &&
      results.some(
        (node) =>
          node !== primaryHeading && node.visible && node.role === 'heading',
      )
    )
      primaryHeading.role = 'h1';

    // Phase 2: bind `relatedNodeId` for input-affix icon buttons after every
    // control has its nodeId (handles prefix icons placed before <input>).
    if (pinnedIconNodeIds.length > 0) {
      const nodeByIdMap = new Map<string, ExtractedNode>();
      for (const node of results) nodeByIdMap.set(node.nodeId, node);
      for (const iconNodeId of pinnedIconNodeIds) {
        const iconEl = byNodeId.get(iconNodeId);
        const info = iconEl ? admittedIconMap.get(iconEl) : undefined;
        if (!iconEl || !info?.isAffix) continue;
        const owning = findOwningSingleLineInput(
          iconEl,
          true,
          nodeIdByElement,
          nodeByIdMap,
        );
        if (owning?.nodeId) {
          const iconNode = nodeByIdMap.get(iconNodeId);
          if (iconNode) iconNode.relatedNodeId = owning.nodeId;
        }
      }
    }

    // Provenance only for a usable field and its native same-owner default;
    // never fall through a native-disabled first submitter. A form with no
    // submitter invokes its own method when there is exactly one blocker.
    const completeScan = scanned < MAX_SCAN && !hitControlCap;
    for (const node of results) {
      if (
        !node.visible ||
        !node.enabled ||
        !BLOCKS_IMPLICIT_SUBMISSION.has(node.inputType ?? '')
      )
        continue;
      const el = byNodeId.get(node.nodeId);
      if (
        !(el instanceof HTMLInputElement) ||
        el.type !== node.inputType ||
        el.matches(':disabled')
      )
        continue;
      const form = el.form;
      if (
        !form ||
        Element.prototype.getRootNode.call(form) !== el.getRootNode()
      )
        continue;
      const controls = formControls.get(form);
      const first = controls?.first;
      if (
        first?.nodeId &&
        byNodeId.get(first.nodeId) === first.element &&
        (first.implicitPostOnly || IMPLICIT_SUBMIT_INPUT_TYPES.has(el.type))
      ) {
        node.nativeImplicitSubmitNodeId = first.nodeId;
        if (first.implicitPostOnly)
          node.nativeFormAction = 'implicit_post_button';
      } else if (
        !first &&
        controls?.blockers === 1 &&
        completeScan &&
        formMethod(form) === 'post'
      ) {
        node.nativeFormAction = 'implicit_post_form';
      }
    }

    // ---- visible text that is not itself a control ---------------------
    // Which ancestor each form field owns ("one form item = one field"). A text
    // run sitting in such a group belongs to that field. Counted once per
    // field instead of running a subtree query per text candidate.
    const groupCounts = new Map<Element, { count: number; field: Element }>();
    for (const el of elements) {
      if (
        !(el instanceof HTMLInputElement) &&
        !(el instanceof HTMLSelectElement) &&
        !(el instanceof HTMLTextAreaElement)
      )
        continue;
      if (el instanceof HTMLInputElement && el.type.toLowerCase() === 'hidden')
        continue;
      let ancestor = el.parentElement;
      for (let depth = 0; ancestor && depth < GROUP_DEPTH; depth += 1) {
        if (isStructural(ancestor)) break;
        const entry = groupCounts.get(ancestor);
        if (entry) entry.count += 1;
        else groupCounts.set(ancestor, { count: 1, field: el });
        ancestor = ancestor.parentElement;
      }
    }
    // The control a text run describes: an explicit ARIA reference wins, else
    // the nearest ancestor that holds exactly one form field (one form item).
    const relatedControl = (el: Element): Element | null => {
      const explicit = referenceOwner.get(el.id);
      if (explicit) return explicit;
      let ancestor = el.parentElement;
      for (let depth = 0; ancestor && depth < GROUP_DEPTH; depth += 1) {
        if (isStructural(ancestor)) return null;
        const entry = groupCounts.get(ancestor);
        if (entry) return entry.count === 1 ? entry.field : null;
        ancestor = ancestor.parentElement;
      }
      return null;
    };
    const detailLabel = (value: Element): Element | null => {
      const label = value.previousElementSibling;
      if (!label) return null;
      if (value.tagName === 'DD')
        return label.tagName === 'DT' &&
          !label.previousElementSibling?.matches('dt') &&
          !value.nextElementSibling?.matches('dd')
          ? label
          : null;
      return (value.matches('.el-descriptions__content') &&
        label.matches('.el-descriptions__label')) ||
        (value.matches('.ant-descriptions-item-content') &&
          label.matches('.ant-descriptions-item-label'))
        ? label
        : null;
    };
    const readOnlyDetail = (el: Element) =>
      visible(el) &&
      el.getBoundingClientRect().width > 0 &&
      el.getBoundingClientRect().height > 0 &&
      !el.closest(`${PRIVATE_CONTROL},[onclick]`) &&
      !hasExistingInteractiveAncestor(el) &&
      !isEditableElement(el) &&
      !hasDirectClickBinding(el) &&
      !el.querySelector(
        `${selector},${PRIVATE_CONTROL},${DETAIL_VALUE},[contenteditable],[onclick]`,
      );
    const described = new Set<Element>();
    type TextItem = {
      el: Element;
      name: string;
      text: string;
      rect: DOMRect;
      order: number;
      related: Element | null;
      label: boolean;
      background?: true;
      explicitRole?: string;
    };
    // Admitted in this order, so a notice at the end of a long page is not lost
    // to the labels and body copy that came before it. When an active blocking
    // modal is open, modal text always gets budget ahead of background text.
    const critical: TextItem[] = []; // live region / ARIA-referenced message
    const messages: TextItem[] = []; // field hint that is not just a label
    const labels: TextItem[] = []; // a field's label (its text is the name too)
    const definitions: TextItem[] = [];
    const ordinary: TextItem[] = []; // body copy
    const bgCritical: TextItem[] = [];
    const bgLabels: TextItem[] = [];
    const bgOrdinary: TextItem[] = [];
    let order = 0;
    for (const candidate of textCandidates) {
      const el = candidate.el;
      // A focused element pushed in above is reported as a control, once.
      if (nodeIdByElement.has(el)) continue;
      if (isInsideElementSet(el, admittedIconSurfaceSet)) continue;
      if (el.closest(CONTROL_TEXT_OWNER) || el.closest(PRIVATE_CONTROL))
        continue;
      if (el.closest('svg')) continue;
      const liveRegion = el.closest(LIVE_REGION);
      if (
        liveRegion &&
        !(candidate.explicitRole && liveRegion === el) &&
        !(
          liveRegion.getAttribute('role') === 'tooltip' &&
          (liveRegion.matches(ELEMENT_DROPDOWN_POPPER) ||
            Boolean(el.closest(ELEMENT_DROPDOWN_POPPER)))
        )
      )
        continue;
      const text = candidate.explicitRole
        ? (el.textContent || '').trim().replace(/\s+/g, ' ')
        : directText(el);
      if (!text) continue;
      const name = candidate.explicitRole
        ? (
            el.getAttribute('data-testid') ||
            el.getAttribute('data-test') ||
            el.getAttribute('aria-label') ||
            el.getAttribute('title') ||
            text.slice(0, 100)
          ).slice(0, 1000)
        : text.slice(0, 1000);
      const related = candidate.background ? null : relatedControl(el);
      const tag = el.tagName.toLowerCase();
      const label =
        tag === 'label' ||
        candidate.explicitRole === 'label' ||
        el.getAttribute('role') === 'label';
      const item: TextItem = {
        el,
        name,
        text,
        rect: candidate.rect,
        order: order++,
        related,
        label,
        ...(candidate.background ? { background: true } : {}),
        ...(candidate.explicitRole
          ? { explicitRole: candidate.explicitRole }
          : {}),
      };
      // Reuse an existing text slot, never create a new control for a pair.
      const value = !candidate.background && el.closest(DETAIL_VALUE);
      if (value && !referenceOwner.has(el.id) && !nodeIdByElement.has(value)) {
        if (described.has(value)) continue;
        const term = detailLabel(value);
        if (
          term &&
          readOnlyDetail(term) &&
          readOnlyDetail(value) &&
          !hasDirectClickBinding(el) &&
          getComputedStyle(el).cursor !== 'pointer'
        ) {
          const caption = textOf(term);
          const content = textOf(value);
          if (caption && content) {
            described.add(value);
            definitions.push({
              ...item,
              explicitRole: 'definition',
              related: null,
              name: caption.slice(0, 1000),
              text: content,
            });
            continue;
          }
        }
      }
      if (inPrivateDetail(el)) continue;
      if (candidate.background) {
        if (
          el.closest('[aria-live]') ||
          Boolean(
            candidate.explicitRole &&
            ['alert', 'status', 'log'].includes(candidate.explicitRole),
          )
        )
          bgCritical.push(item);
        else if (label) bgLabels.push(item);
        else bgOrdinary.push(item);
      } else if (el.closest('[aria-live]') || referenceOwner.has(el.id))
        critical.push(item);
      else if (related && !label) messages.push(item);
      else if (related) labels.push(item);
      else ordinary.push(item);
    }
    const textBuckets = [
      critical,
      messages,
      definitions,
      labels,
      ordinary,
      bgCritical,
      bgLabels,
      bgOrdinary,
    ];
    const admittedText: TextItem[] = [];
    let totalTextItems = 0;
    for (const bucket of textBuckets) {
      totalTextItems += bucket.length;
      const remaining = Math.max(0, MAX_TEXT_NODES - admittedText.length);
      if (remaining > 0) admittedText.push(...bucket.slice(0, remaining));
    }
    const keptText = admittedText.sort(
      (left, right) => left.order - right.order,
    );
    let textCounter = 0;
    for (const item of keptText) {
      const relatedId = item.related
        ? nodeIdByElement.get(item.related)
        : undefined;
      const tag = item.el.tagName.toLowerCase();
      const role =
        item.explicitRole ||
        (tag === 'p'
          ? 'paragraph'
          : tag === 'li'
            ? 'listitem'
            : tag === 'td' || tag === 'th'
              ? 'cell'
              : tag === 'label'
                ? 'label'
                : 'statictext');
      const nodeId = `${fId}_text_${textCounter++}`.slice(0, 120);
      const enabled = !item.background && role !== 'definition';
      if (enabled) byNodeId.set(nodeId, item.el);
      const sortHeader = closestSafe(item.el, 'th,[role="columnheader"]');
      const sortState =
        sortHeader && !isSortDecorationElement(item.el, sortHeader)
          ? extractColumnSortState(sortHeader)
          : undefined;
      results.push({
        nodeId,
        frameId: fId,
        role: role.slice(0, 120),
        name: item.name,
        text: item.text.slice(0, TEXT_LIMIT),
        ...(sortState ? { value: sortState } : {}),
        visible: true,
        enabled,
        bounds: {
          left: Math.round(item.rect.left),
          top: Math.round(item.rect.top),
          width: Math.max(0, Math.round(item.rect.width)),
          height: Math.max(0, Math.round(item.rect.height)),
        },
        isSensitive: false,
        ...(relatedId ? { relatedNodeId: relatedId } : {}),
        ...(isSelected(item.el) ? { selected: true } : {}),
      });
    }

    // Table content is read straight from the DOM: one logical table may be
    // drawn as separate header and body tables plus fixed-column copies.
    const collectDomTables = (): {
      tables: SnapshotTable[];
      tablesOmitted: number;
    } => {
      const ROW_LIMIT = 100;
      const COLUMN_LIMIT = 64;
      const ROOT = '.el-table,.ant-table,[role="grid"],[role="table"],table';
      const GRID = 'table,[role="grid"],[role="table"]';
      const CALENDAR =
        '.el-date-table,.el-month-table,.el-year-table,.el-calendar-table,.ant-picker-content';
      const FIXED_COPY =
        '.el-table__fixed,.el-table__fixed-right,.ant-table-fixed-left,.ant-table-fixed-right';
      const PLACEHOLDER_ROW = '.ant-table-placeholder,.ant-table-measure-row';
      const PAGER =
        '.el-pagination,.ant-pagination,[aria-label*="pagination" i]';
      const CONTROL = 'button,a,[role="button"],[role="link"]';
      const cellsOf = (row: Element) =>
        Array.from(row.children).filter(
          (cell) =>
            /^(TD|TH)$/.test(cell.tagName) ||
            /^(cell|gridcell|rowheader|columnheader)$/.test(
              cell.getAttribute('role') ?? '',
            ),
        );
      const isHeaderRow = (row: Element) =>
        row.closest('thead') !== null ||
        cellsOf(row).every(
          (cell) =>
            cell.tagName === 'TH' ||
            cell.getAttribute('role') === 'columnheader',
        );
      const rowName = (row: Element) => {
        for (const cell of cellsOf(row)) {
          const caption = textOf(cell);
          if (caption)
            return `选择行：${Array.from(caption).slice(0, 30).join('')}`;
        }
        return '';
      };
      for (const [input, node] of unnamedCheckables) {
        const row = input.closest('tr,[role="row"]');
        if (!row) continue;
        if (isHeaderRow(row)) {
          if (node.inputType === 'checkbox') node.name = '全选';
          continue;
        }
        const caption = rowName(row);
        if (caption) {
          node.name = caption;
          rowCaptions.set(input, () => rowName(row) === caption);
        }
      }
      /** Cells by visual column; a merged cell fills every slot it covers. */
      const layout = (rows: Element[]): Element[][] => {
        const grid: Element[][] = rows.map(() => []);
        rows.forEach((row, y) => {
          let x = 0;
          for (const cell of cellsOf(row)) {
            while (grid[y]![x]) x++;
            const { colSpan = 1, rowSpan = 1 } = cell as HTMLTableCellElement;
            const right = x + Math.min(Math.max(1, colSpan), COLUMN_LIMIT);
            const bottom = Math.min(rows.length, y + Math.max(1, rowSpan));
            for (let row = y; row < bottom; row++)
              for (let col = x; col < right; col++) grid[row]![col] ??= cell;
            x = right;
          }
        });
        return grid;
      };

      const roots = Array.from(document.querySelectorAll(ROOT)).filter(
        (el) =>
          !el.matches(CALENDAR) &&
          !closestSafe(el.parentElement, ROOT) &&
          visible(el),
      );
      const paginationOf = (root: Element): string | undefined => {
        let scope: Element | null = root;
        for (let depth = 0; scope && depth < 6; depth++) {
          const area: Element = scope;
          // A wider area holding another table no longer says whose pager it is.
          if (roots.some((other) => other !== root && area.contains(other)))
            return undefined;
          const pager = Array.from(area.querySelectorAll(PAGER)).find(visible);
          if (pager) {
            const current = pager.querySelector(
              '.number.is-active,.ant-pagination-item-active,[aria-current="page"],[aria-current="true"]',
            );
            const size = pager.querySelector<HTMLInputElement>(
              '.el-pagination__sizes input',
            )?.value;
            const stateOf = (selector: string) => {
              const button = pager.querySelector(selector);
              if (!button) return undefined;
              return button.matches(
                ':disabled,[aria-disabled="true"],.ant-pagination-disabled,.is-disabled',
              ) || button.querySelector(':disabled,[aria-disabled="true"]')
                ? '不可点'
                : '可点';
            };
            const previous = stateOf('.btn-prev,.ant-pagination-prev');
            const next = stateOf('.btn-next,.ant-pagination-next');
            return [
              textOf(pager).slice(0, 300),
              current ? `当前页=${textOf(current).slice(0, 20)}` : '',
              size ? `每页=${size.slice(0, 40)}` : '',
              previous ? `上一页=${previous}` : '',
              next ? `下一页=${next}` : '',
            ]
              .filter(Boolean)
              .join('；');
          }
          scope = area.parentElement;
        }
        return undefined;
      };

      const readTable = (root: Element): SnapshotTable | null => {
        const grids = (
          root.matches(GRID)
            ? [root]
            : Array.from(root.querySelectorAll(GRID)).filter(
                (table) =>
                  !closestSafe(table.parentElement, 'td,th') &&
                  !closestSafe(table, FIXED_COPY),
              )
        ).filter(visible);
        const headerRows: Element[] = [];
        const bodyRows: Element[] = [];
        for (const table of grids)
          for (const row of Array.from(
            table.querySelectorAll('thead tr,tbody tr,[role="row"]'),
          )) {
            if (
              row.closest(GRID) !== table ||
              row.matches(PLACEHOLDER_ROW) ||
              !cellsOf(row).length ||
              !visible(row)
            )
              continue;
            if (!bodyRows.length && isHeaderRow(row)) headerRows.push(row);
            else bodyRows.push(row);
          }
        if (!headerRows.length && !bodyRows.length) return null;

        const headerGrid = layout(headerRows);
        const kept = bodyRows.slice(0, ROW_LIMIT);
        const bodyGrid = layout(kept);
        const width = Math.max(
          0,
          ...[...headerGrid, ...bodyGrid].map((row) => row.length),
        );
        const labels = Array.from({ length: width }, (_, col) =>
          Array.from(
            new Set(
              headerGrid.map((row) => (row[col] ? textOf(row[col]!) : '')),
            ),
          )
            .filter(Boolean)
            .join(' / '),
        );
        // A cell merged across columns is written once, in its first column.
        const texts = bodyGrid.map((row) =>
          labels.map((_, col) =>
            row[col] && row[col] !== row[col - 1] ? textOf(row[col]!) : '',
          ),
        );
        const onlyControls = (col: number) =>
          bodyGrid.some((row) => row[col]?.querySelector(CONTROL)) &&
          bodyGrid.every((row) => !row[col] || !textOf(row[col]!, CONTROL));
        const columns = labels
          .map((_, col) => col)
          .filter((col) =>
            /^(?:操作|actions?|operations?)?$/i.test(labels[col]!)
              ? texts.some((row) => row[col]) && !onlyControls(col)
              : true,
          );
        const shown = columns.slice(0, COLUMN_LIMIT);
        const name = (col: number) =>
          (labels[col] || `列 ${col + 1}`).slice(0, 200);
        let cellsTruncated = 0;
        const pagination = paginationOf(root);
        return {
          headers: shown.map(name),
          ...(pagination ? { pagination } : {}),
          sort: shown
            .flatMap((col) => {
              const state = extractColumnSortState(
                headerGrid.at(-1)?.[col] ?? null,
              );
              return state
                ? [
                    {
                      column: name(col),
                      direction:
                        state === '排序：升序'
                          ? ('ascending' as const)
                          : state === '排序：降序'
                            ? ('descending' as const)
                            : ('default' as const),
                    },
                  ]
                : [];
            })
            .slice(0, 16),
          rows: texts.map((row, index) => ({
            cells: shown.map((col) => {
              const chars = Array.from(row[col]!);
              if (chars.length <= 300) return row[col]!;
              cellsTruncated++;
              return chars.slice(0, 300).join('');
            }),
            // Every captured node of the row, so a click on any of them can
            // be traced back to the record it belongs to.
            controlNodeIds: [
              kept[index]!,
              ...Array.from(kept[index]!.querySelectorAll('*')),
            ]
              .flatMap((el) => nodeIdByElement.get(el) ?? [])
              .slice(0, 100),
          })),
          totalRows: bodyRows.length,
          rowsOmitted: bodyRows.length - kept.length,
          cellsTruncated,
          cellsOmitted: (columns.length - shown.length) * kept.length,
        };
      };
      return {
        tables: roots
          .slice(0, 20)
          .map(readTable)
          .filter((table): table is SnapshotTable => table !== null),
        tablesOmitted: Math.max(0, roots.length - 20),
      };
    };

    // Any visible text that did not make it in is a clipped observation, no
    // matter which cap dropped it.
    const textClipped =
      textCandidateOverflow || keptText.length < totalTextItems;
    const stateDigestParts: string[] = [];
    if (typeof document.querySelectorAll === 'function') {
      try {
        const safeDigestText = (el: Element, maxLen: number): string => {
          if (
            el.matches(PRIVATE_CONTROL) ||
            el.closest(PRIVATE_CONTROL) ||
            (typeof el.querySelector === 'function' &&
              el.querySelector(PRIVATE_CONTROL))
          ) {
            return '[private]';
          }
          return (el.textContent || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, maxLen);
        };
        const sortTokens = new Set([
          'ascending',
          'descending',
          'is-ascending',
          'is-descending',
          'sort--active',
          'active',
          'ant-table-column-sorter-up',
          'ant-table-column-sorter-down',
          'ant-table-column-sort',
          'vxe-sort--asc-btn',
          'vxe-sort--desc-btn',
        ]);
        let sortCount = 0;
        for (const el of document.querySelectorAll(
          '[aria-sort],th.ascending,th.descending,[role="columnheader"].ascending,[role="columnheader"].descending,.is-sortable.ascending,.is-sortable.descending,.el-table__cell.ascending,.el-table__cell.descending,.ant-table-column-sorter-up.active,.ant-table-column-sorter-down.active,.ant-table-column-sort,.sort--active,.is-ascending,.is-descending',
        )) {
          if (sortCount >= 60) break;
          if (hasClass(el, 'sort-caret')) continue;
          if (!checkVisibility(el)) continue;
          const ariaSort = el.getAttribute('aria-sort') || '';
          const classes = Array.from(el.classList ?? [])
            .filter((token) => sortTokens.has(token))
            .sort()
            .join('.');
          if (!ariaSort && !classes) continue;
          const header = el.closest('th,[role="columnheader"]') ?? el;
          stateDigestParts.push(
            `sort:${ariaSort}:${classes}:${safeDigestText(header, 60)}`,
          );
          sortCount++;
        }
        let activePageCount = 0;
        for (const el of document.querySelectorAll(
          '.ant-pagination-item-active,.el-pager .is-active,.el-pager .active,[aria-current="page"]',
        )) {
          if (activePageCount >= 20) break;
          if (!checkVisibility(el)) continue;
          const label =
            el.closest(PRIVATE_CONTROL) || el.matches(PRIVATE_CONTROL)
              ? '[private]'
              : (
                  el.getAttribute('title') ||
                  el.getAttribute('aria-label') ||
                  ''
                ).slice(0, 40);
          stateDigestParts.push(`page:${safeDigestText(el, 40)}:${label}`);
          activePageCount++;
        }
        const tables = Array.from(
          document.querySelectorAll(
            'table,[role="table"],[role="grid"],.el-table,.ant-table',
          ),
        )
          .filter(
            (table, _idx, list) =>
              !list.some((other) => other !== table && other.contains(table)),
          )
          .slice(0, 10);
        for (let tIdx = 0; tIdx < tables.length; tIdx++) {
          const table = tables[tIdx]!;
          if (!checkVisibility(table)) continue;
          const rawRows = Array.from(
            table.querySelectorAll(
              'tbody tr:not(.ant-table-measure-row),[role="rowgroup"] [role="row"],[role="row"]',
            ),
          ).filter((row) => {
            if (!checkVisibility(row)) return false;
            if (
              row.tagName.toLowerCase() === 'tr' &&
              row.closest('thead') !== null
            ) {
              return false;
            }
            if (
              row.getAttribute('role') === 'row' &&
              row.querySelector('[role="columnheader"]') !== null &&
              row.querySelector('[role="cell"],[role="gridcell"]') === null
            ) {
              return false;
            }
            return true;
          });
          const dedupedRows = Array.from(new Set(rawRows));
          if (dedupedRows.length === 0) continue;
          const sampledIndices = new Set<number>();
          const headEnd = Math.min(5, dedupedRows.length);
          for (let i = 0; i < headEnd; i++) sampledIndices.add(i);
          const tailStart = Math.max(0, dedupedRows.length - 5);
          for (let i = tailStart; i < dedupedRows.length; i++)
            sampledIndices.add(i);
          stateDigestParts.push(`table:${tIdx}:count=${dedupedRows.length}`);
          for (const rIdx of sampledIndices) {
            const row = dedupedRows[rIdx]!;
            stateDigestParts.push(
              `table:${tIdx}:row:${rIdx}:${safeDigestText(row, 160)}`,
            );
          }
        }
        let expandedCount = 0;
        for (const el of document.querySelectorAll('[aria-expanded]')) {
          if (expandedCount >= 100) break;
          if (!checkVisibility(el)) continue;
          const expanded = el.getAttribute('aria-expanded') || '';
          const elRole = el.getAttribute('role') || el.tagName.toLowerCase();
          const label =
            el.matches(PRIVATE_CONTROL) || el.closest(PRIVATE_CONTROL)
              ? '[private]'
              : (el.getAttribute('aria-label') || safeDigestText(el, 60)).slice(
                  0,
                  60,
                );
          stateDigestParts.push(`expanded:${elRole}:${expanded}:${label}`);
          expandedCount++;
        }
        let floatingCount = 0;
        for (const el of document.querySelectorAll(
          '[role="tooltip"],.ant-tooltip,.el-tooltip__popper,[role="listbox"],[role="menu"],.ant-dropdown,.el-dropdown-menu,.ant-select-dropdown,.el-select-dropdown,.el-select-v2__popper,.el-cascader__dropdown,.el-cascader-panel,.ant-cascader-dropdown,.el-popover',
        )) {
          if (floatingCount >= 40) break;
          if (el.closest('.ant-select-dropdown-hidden')) continue;
          if (!checkVisibility(el)) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const elRole = el.getAttribute('role') || el.tagName.toLowerCase();
          stateDigestParts.push(
            `floating:${elRole}:${safeDigestText(el, 160)}`,
          );
          floatingCount++;
        }
        let tagCriteriaCount = 0;
        for (const el of document.querySelectorAll(
          '.el-cascader__tags .el-tag,.el-select__tags .el-tag,.el-select-v2__tags .el-tag,.fc-search-criteria .fc-search-criteria-item',
        )) {
          if (tagCriteriaCount >= 60) break;
          if (!checkVisibility(el)) continue;
          if (
            el.matches(PRIVATE_CONTROL) ||
            el.closest(PRIVATE_CONTROL) ||
            (typeof el.querySelector === 'function' &&
              el.querySelector(PRIVATE_CONTROL))
          ) {
            continue;
          }
          const isCriteria = hasClass(el, 'fc-search-criteria-item');
          const textVal = isCriteria
            ? safeDigestText(el, 80)
            : extractElTagText(el).slice(0, 60);
          if (!textVal) continue;
          stateDigestParts.push(
            `${isCriteria ? 'criteria' : 'tag'}:${textVal}`,
          );
          tagCriteriaCount++;
        }
        const checkedStateTokens = new Set([
          'el-checkbox',
          'el-checkbox__input',
          'el-radio',
          'el-radio__input',
          'el-switch',
          'is-checked',
          'ant-checkbox-checked',
          'ant-radio-checked',
          'ant-switch-checked',
          'el-table-filter__list-item',
          'el-tabs__item',
          'is-active',
          'ant-tabs-tab-active',
        ]);
        let checkedCount = 0;
        for (const el of document.querySelectorAll(
          '.el-checkbox.is-checked,.el-checkbox__input.is-checked,.el-radio.is-checked,.el-radio__input.is-checked,.el-switch.is-checked,.ant-checkbox-checked,.ant-radio-checked,.ant-switch-checked,input[type="checkbox"]:checked,input[type="radio"]:checked,.el-table-filter__list-item.is-active,.el-tabs__item.is-active,.ant-tabs-tab-active',
        )) {
          if (checkedCount >= 80) break;
          if (
            el.matches(PRIVATE_CONTROL) ||
            el.closest(PRIVATE_CONTROL) ||
            (typeof el.querySelector === 'function' &&
              el.querySelector(PRIVATE_CONTROL))
          ) {
            continue;
          }
          if (
            hasClass(el, 'el-checkbox__input') &&
            el.closest('.el-checkbox.is-checked')
          ) {
            continue;
          }
          if (
            hasClass(el, 'el-radio__input') &&
            el.closest('.el-radio.is-checked')
          ) {
            continue;
          }
          if (!checkVisibility(el)) continue;
          const elRole =
            el.getAttribute('role') ||
            (el instanceof HTMLInputElement
              ? el.type.toLowerCase()
              : el.tagName.toLowerCase());
          const classes = Array.from(el.classList ?? [])
            .filter((token) => checkedStateTokens.has(token))
            .sort()
            .join('.');
          let labelSource = el.getAttribute('aria-label') || '';
          if (!labelSource) {
            if (el instanceof HTMLInputElement) {
              labelSource =
                Array.from(el.labels ?? [])
                  .map((lbl) => safeDigestText(lbl, 60))
                  .filter(Boolean)
                  .join(' ') ||
                (el.closest('label')
                  ? safeDigestText(el.closest('label')!, 60)
                  : '') ||
                el.name ||
                el.id ||
                '';
            } else if (
              hasClass(el, 'el-checkbox__input') ||
              hasClass(el, 'el-radio__input')
            ) {
              labelSource = safeDigestText(
                el.closest('.el-checkbox,.el-radio') ?? el,
                60,
              );
            } else if (
              hasClass(el, 'ant-checkbox-checked') ||
              hasClass(el, 'ant-radio-checked')
            ) {
              labelSource = safeDigestText(
                el.closest('.ant-checkbox-wrapper,.ant-radio-wrapper') ?? el,
                60,
              );
            } else {
              labelSource = safeDigestText(el, 60);
            }
          }
          if (!labelSource && el.closest('.el-cascader-node')) {
            labelSource = safeDigestText(el.closest('.el-cascader-node')!, 60);
          }
          const label = labelSource.replace(/\s+/g, ' ').trim().slice(0, 60);
          stateDigestParts.push(`checked:${elRole}:${classes}:${label}`);
          checkedCount++;
        }
      } catch {
        // Minimal/mock DOM without full selector support degrades to node fields.
      }
    }
    const baseUri =
      typeof (document as { baseURI?: unknown }).baseURI === 'string'
        ? (document as { baseURI: string }).baseURI
        : undefined;
    let domTables: ReturnType<typeof collectDomTables> | undefined;
    try {
      domTables = collectDomTables();
    } catch {
      // Supplementary evidence: an odd DOM must not fail the snapshot.
    }
    // Record the slot at observation time, before a remount can detach the
    // old element. Native fields use their form's order, other controls use
    // their immediate parent. Cache indices to keep wide forms linear.
    const positions: TargetRegistry['positions'] = new Map();
    const slots = new Map<ArrayLike<Element>, Map<Element, number>>();
    for (const [id, el] of byNodeId) {
      const form =
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement ||
        el instanceof HTMLButtonElement
          ? el.form
          : null;
      const owner = form ?? el.parentElement;
      const siblings = form?.elements ?? owner?.children;
      if (!owner || !siblings || el.getAttribute('aria-labelledby')) continue;
      let indices = slots.get(siblings);
      if (!indices) {
        indices = new Map(Array.from(siblings, (child, i) => [child, i]));
        slots.set(siblings, indices);
      }
      const slot = indices.get(el);
      if (slot === undefined) continue;
      positions.set(id, {
        owner,
        slot,
        key: JSON.stringify([
          el.tagName,
          controlLabels.get(el),
          el.getAttribute('name'),
          el.getAttribute('href'),
          el.getAttribute('aria-checked'),
          el.getAttribute('aria-pressed'),
          el instanceof HTMLInputElement && el.checked,
        ]),
      });
    }
    const dropdownInventory = (() => {
      const items: Array<{ el: Element; root: Element; name: string }> = [];
      const roots = new Set(dropdownMenuRoots);
      for (const el of dropdownMenuItems) {
        if (
          isSensitiveDropdownCaption(el) ||
          closestSafe(el, DROPDOWN_SELECT_SURFACE_SELECTOR)
        ) {
          continue;
        }
        let root = closestSafe(el, DROPDOWN_MENU_ROOT_SELECTOR);
        if (!root) {
          for (
            let cur = el.parentElement;
            cur && cur !== document.body;
            cur = cur.parentElement
          ) {
            if (!isModalSurfaceVisible(cur)) {
              root = cur;
              break;
            }
          }
          root ??= el;
        }
        if (isModalSurfaceVisible(el) || isModalSurfaceVisible(root)) continue;
        const name = String(
          el.getAttribute('aria-label') ||
            (el as HTMLElement).innerText ||
            el.textContent ||
            el.getAttribute('title') ||
            '',
        )
          .replace(/\s+/gu, ' ')
          .trim()
          .slice(0, 200);
        if (!name) continue;
        roots.add(root);
        items.push({ el, root, name });
      }

      const add = <T>(map: Map<string, Set<T>>, key: string, value: T) => {
        let values = map.get(key);
        if (!values) map.set(key, (values = new Set()));
        values.add(value);
      };
      const addRelation = (
        map: Map<Element, Set<Element>>,
        key: Element,
        value: Element,
      ) => {
        let values = map.get(key);
        if (!values) map.set(key, (values = new Set()));
        values.add(value);
      };
      const triggers = new Set(dropdownTriggers);
      const rootsByComponent = new Map<Element, Set<Element>>();
      const triggersByComponent = new Map<Element, Set<Element>>();
      const triggersByRoot = new Map<Element, Set<Element>>();
      const rootsByTrigger = new Map<Element, Set<Element>>();
      const link = (root: Element, trigger: Element) => {
        addRelation(triggersByRoot, root, trigger);
        addRelation(rootsByTrigger, trigger, root);
      };
      const componentOf = (el: Element) =>
        closestSafe(el, '.el-dropdown,.ant-dropdown');
      const itemCount = new Map<Element, number>();
      for (const item of items) {
        itemCount.set(item.root, (itemCount.get(item.root) ?? 0) + 1);
      }

      const containerIds = new Set<string>();
      const referencesById = new Map<string, Set<Element>>();
      for (const root of roots) {
        const component = componentOf(root);
        if (component) addRelation(rootsByComponent, component, root);
        for (
          let cur: Element | null = root;
          cur && cur !== document.body;
          cur = cur.parentElement
        ) {
          const id = cur.getAttribute('id');
          if (id && !dropdownDuplicateIds.has(id)) containerIds.add(id);
          for (const id of (cur.getAttribute('aria-labelledby') || '').split(
            /\s+/u,
          )) {
            const trigger = dropdownDuplicateIds.has(id)
              ? undefined
              : dropdownElementsById.get(id);
            if (
              trigger &&
              !isDropdownSelectSurface(trigger) &&
              (dropdownTriggers.includes(trigger) ||
                ['button', 'a'].includes(trigger.tagName.toLowerCase()) ||
                ['button', 'link', 'tab'].includes(
                  trigger.getAttribute('role') || '',
                ) ||
                trigger.hasAttribute('tabindex'))
            ) {
              triggers.add(trigger);
            }
          }
        }
      }
      for (const trigger of dropdownReferenceTriggers) {
        for (const attribute of ['aria-controls', 'aria-owns']) {
          for (const id of (trigger.getAttribute(attribute) || '').split(
            /\s+/u,
          )) {
            if (!containerIds.has(id)) continue;
            triggers.add(trigger);
            add(referencesById, id, trigger);
          }
        }
      }
      for (const trigger of triggers) {
        const component = componentOf(trigger);
        if (component) addRelation(triggersByComponent, component, trigger);
      }

      for (const root of roots) {
        const explicit = new Set<Element>();
        for (
          let cur: Element | null = root;
          cur && cur !== document.body;
          cur = cur.parentElement
        ) {
          const id = cur.getAttribute('id');
          if (id) {
            for (const trigger of referencesById.get(id) ?? [])
              explicit.add(trigger);
          }
          for (const labelId of (
            cur.getAttribute('aria-labelledby') || ''
          ).split(/\s+/u)) {
            const trigger = dropdownDuplicateIds.has(labelId)
              ? undefined
              : dropdownElementsById.get(labelId);
            if (trigger && triggers.has(trigger)) explicit.add(trigger);
          }
        }
        if (explicit.size) {
          for (const trigger of explicit) link(root, trigger);
          continue;
        }
        const component = componentOf(root);
        const componentRoots = component
          ? rootsByComponent.get(component)
          : undefined;
        const componentTriggers = component
          ? triggersByComponent.get(component)
          : undefined;
        if (componentRoots?.size === 1 && componentTriggers?.size === 1) {
          link(root, componentTriggers.values().next().value!);
          continue;
        }
        const siblings = root.parentElement
          ? Array.from(root.parentElement.children)
          : [];
        const index = siblings.indexOf(root);
        const previous = index > 0 ? siblings[index - 1] : undefined;
        if (
          previous &&
          triggers.has(previous) &&
          dropdownTriggers.includes(previous) &&
          !hasDropdownReferences(previous)
        ) {
          link(root, previous);
        }
      }

      const resultByElement = new Map<Element, ExtractedNode>();
      for (const node of results) {
        const el = byNodeId.get(node.nodeId);
        if (el) resultByElement.set(el, node);
      }
      const triggerNames = new Map<Element, string>();
      for (const trigger of triggers) {
        if (isSensitiveDropdownCaption(trigger)) {
          triggerNames.set(trigger, '');
          continue;
        }
        const node = resultByElement.get(trigger);
        const synthetic = node?.name.startsWith(`${node.role}_`)
          ? node.name.slice(node.role.length + 1)
          : '';
        const name =
          trigger.getAttribute('aria-label') ||
          (node?.visible && !node.isSensitive && !/^\d+$/u.test(synthetic)
            ? node.name
            : '') ||
          trigger.getAttribute('title') ||
          (trigger as HTMLElement).innerText ||
          trigger.textContent ||
          '';
        triggerNames.set(trigger, String(name).replace(/\s+/gu, ' ').trim());
      }
      const collapsedItems: Array<{ name: string; triggerName?: string }> = [];
      let collapsedItemsOmitted = 0;
      for (const item of items) {
        const linked = triggersByRoot.get(item.root);
        const trigger =
          linked?.size === 1 ? linked.values().next().value : undefined;
        const triggerName = trigger ? triggerNames.get(trigger) || '' : '';
        if (collapsedItems.length < 100) {
          collapsedItems.push({
            name: item.name,
            ...(triggerName ? { triggerName } : {}),
          });
        } else {
          collapsedItemsOmitted++;
        }
      }
      const unexpandedTriggers: string[] = [];
      let unexpandedTriggersOmitted = 0;
      for (const trigger of triggers) {
        if (
          !isModalSurfaceVisible(trigger) ||
          trigger.getAttribute('aria-expanded') === 'true'
        ) {
          continue;
        }
        const associated = rootsByTrigger.get(trigger);
        if (
          associated?.size &&
          [...associated].some(
            (root) => isModalSurfaceVisible(root) || itemCount.has(root),
          )
        ) {
          continue;
        }
        if (unexpandedTriggers.length < 100)
          unexpandedTriggers.push(
            triggerNames.get(trigger) || '未命名下拉触发器',
          );
        else unexpandedTriggersOmitted++;
      }
      return {
        collapsedItems,
        collapsedItemsOmitted,
        unexpandedTriggers,
        unexpandedTriggersOmitted,
        scanIncomplete: scanned >= MAX_SCAN || hitControlCap,
      };
    })();

    return {
      document,
      url: document.URL,
      positions,
      results,
      truncated:
        scanned >= MAX_SCAN ||
        bgScanned >= MAX_SCAN ||
        hitControlCap ||
        textClipped,
      modalBlocksSubframes,
      stateDigestParts,
      pinnedIconNodeIds,
      tables: domTables?.tables,
      tablesOmitted: domTables?.tablesOmitted,
      dropdownInventory,
      byNodeId,
      // Only the exact observed surface, still associated with this native input.
      checkableSurface: (id: string) => {
        const input = byNodeId.get(id);
        if (!(input instanceof HTMLInputElement) || !input.isConnected)
          return null;
        if (rowCaptions.get(input)?.() === false) return null;
        const surface = checkableSurfaces.get(input);
        return surface && surface === surfaceFor(input) ? surface : null;
      },
      baseUri,
    };
  }, args);

  let rawNodes: {
    results: ExtractedNode[];
    truncated: boolean;
    modalBlocksSubframes?: boolean | undefined;
    stateDigestParts?: string[] | undefined;
    pinnedIconNodeIds?: string[] | undefined;
    tables?: SnapshotTable[] | undefined;
    tablesOmitted?: number | undefined;
    dropdownInventory: NonNullable<BrowserSnapshot['dropdownInventory']>;
    baseUri?: string | undefined;
  };
  try {
    assertActive?.();
    rawNodes = await handle.evaluate((value) => ({
      results: value.results,
      truncated: value.truncated,
      modalBlocksSubframes: value.modalBlocksSubframes,
      stateDigestParts: value.stateDigestParts,
      pinnedIconNodeIds: value.pinnedIconNodeIds,
      tables: value.tables,
      tablesOmitted: value.tablesOmitted,
      dropdownInventory: value.dropdownInventory,
      baseUri: value.baseUri,
    }));
    assertActive?.();
  } catch (error) {
    const cleanup = handle.dispose().catch(() => undefined);
    if (!assertActive) await cleanup;
    throw error;
  }

  const frameUrl = frame.url();
  const baseUrl =
    rawNodes.baseUri && /^https?:\/\//iu.test(rawNodes.baseUri)
      ? rawNodes.baseUri
      : /^https?:\/\//iu.test(frameUrl)
        ? frameUrl
        : mainFallbackUrl && /^https?:\/\//iu.test(mainFallbackUrl)
          ? mainFallbackUrl
          : undefined;

  const stateDigest =
    Array.isArray(rawNodes.stateDigestParts) &&
    rawNodes.stateDigestParts.length > 0
      ? createHash('sha256')
          .update(
            JSON.stringify(
              rawNodes.stateDigestParts.map((part) =>
                createHash('sha256')
                  .update(
                    scrubCaptionAssignments(
                      redact ? redact(String(part)) : String(part),
                    ),
                  )
                  .digest('hex')
                  .slice(0, 16),
              ),
            ),
          )
          .digest('hex')
          .slice(0, 16)
      : undefined;

  // Apply Node.js-side regex sanitization
  return {
    nodes: rawNodes.results.map(({ isSensitive, rawHref, ...node }) => {
      const normalizedHref =
        !isSensitive && node.visible && rawHref
          ? normalizeSameOriginHref(rawHref, {
              baseUrl,
              mainOrigin,
              redact,
            })
          : undefined;
      // A credential label and its value may be in separate sibling elements.
      if (
        node.role === 'definition' &&
        new RegExp(CAPTION_CREDENTIAL).test(`${node.name}:`)
      ) {
        node.text = '[redacted]';
        isSensitive = true;
      }
      const clean = scrubSnapshotNodeCaptions(
        {
          ...node,
          ...(normalizedHref ? { href: normalizedHref } : {}),
        },
        redact,
      );
      return {
        ...clean,
        ...(isSensitive ? { sensitive: true } : {}),
        ...(node.value !== undefined
          ? { value: sanitizeText(node.value).slice(0, 200) }
          : {}),
        ...(node.placeholder
          ? { placeholder: sanitizeText(node.placeholder).slice(0, 200) }
          : {}),
      };
    }),
    truncated: rawNodes.truncated,
    modalBlocksSubframes: Boolean(rawNodes.modalBlocksSubframes),
    ...(stateDigest ? { stateDigest } : {}),
    tables: rawNodes.tables ?? [],
    tablesOmitted: rawNodes.tablesOmitted ?? 0,
    dropdownInventory: cleanDropdownInventory(
      rawNodes.dropdownInventory ?? {
        collapsedItems: [],
        collapsedItemsOmitted: 0,
        unexpandedTriggers: [],
        unexpandedTriggersOmitted: 0,
        scanIncomplete: true,
      },
      redact,
    ),
    ...(Array.isArray(rawNodes.pinnedIconNodeIds) &&
    rawNodes.pinnedIconNodeIds.length > 0
      ? { pinnedIconNodeIds: rawNodes.pinnedIconNodeIds }
      : {}),
    registry: handle,
  };
}
