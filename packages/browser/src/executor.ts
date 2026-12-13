import type { ElementHandle, Frame, JSHandle, Page, Request } from 'playwright';
import { randomUUID } from 'node:crypto';
import type {
  ToolCall,
  ToolResult,
  BrowserSnapshot,
  Artifact,
  CriterionResult,
  Verdict,
  InputRequest,
  CaseDefinition,
  Finding,
  Reproduction,
  JsonValue,
  NetworkEntry,
} from '@localqa/contracts';
import {
  getRootValidator,
  getToolResultValidator,
  validateContract,
  toolMetadata,
} from '@localqa/contracts';
import {
  STABLE_REASON_CODES,
  type ActionTargetMetadata,
  type PolicyCheckResult,
  type StableReasonCode,
  type ActionReadFailure,
  type ActionReadFailureSummary,
} from './types.js';
import { PolicyInterceptor, isButtonLikeNode } from './policy.js';
import { resolveTarget } from './resolver.js';
import { fieldClickPosition } from './click-point.js';
import { selectCustomOption } from './custom-select.js';
import {
  buildOriginSummarySnapshot,
  captureBrowserSnapshot,
  clearTrackedMainDocumentStatus,
  formatOriginSummaryUrl,
  getTrackedMainDocumentGeneration,
  isSameOriginOwnedFrame,
  isTrackedMainDocumentResponseCurrent,
  normalizeMainDocumentUrl,
  recordTrackedMainDocumentStatus,
  resolveFallbackMainDocumentStatus,
  snapshotEnterButton,
  snapshotIsPinnedIconButton,
  snapshotNodeElement,
  type SnapshotOptions,
  type SnapshotPublication,
} from './snapshot.js';
import type { BrowserExecuteToolOptions } from './port.js';
import type { DialogAnswer, SessionRecorder } from './recorder.js';
import type {
  DomSettleResult,
  WaitAndRecoveryManager,
  WriteDomSettle,
  WriteNetworkWatch,
} from './waiter.js';
import { beforeWriteDeadline } from './write-observation.js';
import {
  isPageClosed,
  isTargetClosedError,
  safePageUrl,
  type SwitchPageResult,
} from './page-tabs.js';
import { sanitizeUrl } from './redaction.js';

const preDispatchVersionConflictResults = new WeakSet<ToolResult>();

export function markPreDispatchVersionConflict(result: ToolResult): ToolResult {
  if (result.reasonCode === STABLE_REASON_CODES.VERSION_CONFLICT) {
    preDispatchVersionConflictResults.add(result);
  }
  return result;
}

export function isPreDispatchVersionConflict(
  result: ToolResult | null | undefined,
): boolean {
  return Boolean(
    result &&
    result.reasonCode === STABLE_REASON_CODES.VERSION_CONFLICT &&
    preDispatchVersionConflictResults.has(result),
  );
}

export interface PressNoEffectHint {
  key: string;
  inputNodeId?: string | undefined;
  searchButtonNodeId?: string | undefined;
  searchButtonName?: string | undefined;
  message: string;
}

const pressNoEffectHints = new WeakMap<ToolResult, PressNoEffectHint>();

export function markPressNoEffectHint(
  result: ToolResult,
  hint: PressNoEffectHint,
): ToolResult {
  pressNoEffectHints.set(result, { ...hint });
  return result;
}

export function getPressNoEffectHint(
  result: ToolResult | null | undefined,
): PressNoEffectHint | undefined {
  if (!result) return undefined;
  const hint = pressNoEffectHints.get(result);
  return hint ? { ...hint } : undefined;
}

const CACHE_BUST_QUERY_PARAMS = new Set([
  '_t',
  '_ts',
  't',
  'ts',
  'timestamp',
  '_',
  'nonce',
  'rand',
  'r',
]);

const NOISE_OR_HEARTBEAT_URL_REGEX =
  /(?:^|[/._?&=-])(?:heartbeat|healthz?|livez|readyz?|ping|keep[-_]?alive|session[-_]?check|refresh[-_]?token|unread[-_]?(?:count|msg|message|notice|num)|notice[-_]?count|message[-_]?count|poll(?:ing)?|metrics|telemetry|analytics|track(?:ing)?|beacon|collect|sentry|apm|rum|sockjs-node|__vite_ping|hot-update)(?=$|[/._?&=-])/;

const POLLING_HISTORY_WINDOW_MS = 60_000;
const PRESS_BUSINESS_REQUEST_WAIT_MS = 1_200;
const PRESS_BUSINESS_RENDER_QUIET_MS = 150;

const SINGLE_LINE_TEXT_INPUT_ROLES = new Set([
  'text',
  'search',
  'searchbox',
  'textbox',
  'number',
  'email',
  'tel',
  'url',
]);

const SEARCH_BUTTON_SEMANTIC_REGEX = /搜索|查询|检索|search/i;
const CLEAR_BUTTON_SEMANTIC_REGEX =
  /清除|清空|clear|close-circle|circle-close/i;

/**
 * Normalizes an HTTP(S) request into a stable signature for polling detection,
 * stripping common cache-busting query parameters while keeping semantic params
 * in deterministic sorted order.
 */
export function normalizePollingSignature(
  method: string,
  rawUrl: string,
): string | null {
  if (!rawUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const entries: Array<[string, string]> = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    if (CACHE_BUST_QUERY_PARAMS.has(key.toLowerCase())) continue;
    entries.push([key, value]);
  }
  entries.sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]),
  );
  const remaining = new URLSearchParams();
  for (const [key, value] of entries) {
    remaining.append(key, value);
  }
  const search = remaining.toString();
  const remainingSearch = search ? `?${search}` : '';
  const normalizedMethod = (method || 'GET').trim().toUpperCase();
  return `${normalizedMethod} ${parsed.origin}${parsed.pathname}${remainingSearch}`;
}

/**
 * Identifies background heartbeat, health-check, unread-badge polling,
 * telemetry/analytics, or dev hot-reload URLs that should not count as
 * user-triggered business requests during press(Enter).
 */
export function isLikelyNoiseOrHeartbeatUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  let target: string;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    target = `${parsed.hostname}${parsed.pathname}${parsed.search}`;
  } catch {
    target = rawUrl.split('#')[0] ?? rawUrl;
  }
  const normalized = target
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase();
  return NOISE_OR_HEARTBEAT_URL_REGEX.test(normalized);
}

/** Bounded action-scoped failed read evidence; paths are query-free and redacted. */
export const ACTION_READ_FAILURE_LIMIT = 5;
export const ACTION_READ_FAILURE_PATH_LIMIT = 160;

function tokenLikePathSegment(segment: string): boolean {
  let value = segment;
  try {
    value = decodeURIComponent(segment);
  } catch {
    // Keep malformed path encoding as displayed.
  }
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
      value,
    ) ||
    /^[0-9a-f]{32,}$/iu.test(value) ||
    /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/u.test(value)
  )
    return true;
  return value
    .split(/[-_.~]/)
    .some(
      (part) =>
        part.length >= 16 &&
        /^[A-Za-z0-9+/=]+$/u.test(part) &&
        /[A-Za-z]/u.test(part) &&
        /[0-9]/u.test(part),
    );
}

function pathSegmentContainsSecretAssignment(value: string): boolean {
  return /^(?:access[-_]?tokens?|refresh[-_]?tokens?|tokens?|keys?|session(?:s|[-_]?ids?)?|signatures?|sigs?|auth(?:orization|orize|z)?|credentials?|secrets?|api[-_]?keys?|passwords?|passwds?|bearers?|jwts?|codes?|otps?|verification[-_]?codes?|csrf|xsrf|cookies?|ids?|uuids?|identifiers?)[-_.:=]+[^/]+$/iu.test(
    value,
  );
}

export function safeReadFailurePath(rawUrl: string): string {
  try {
    const pathname = new URL(sanitizeUrl(rawUrl)).pathname.replace(
      /%2f|%5c/giu,
      '/',
    );
    const segments = pathname.split('/');
    let redactNext = false;
    const path = segments
      .map((segment) => {
        let decoded = segment;
        try {
          decoded = decodeURIComponent(segment);
        } catch {
          // Keep the raw segment for matching below.
        }
        const secretMarker =
          /^(?:access[-_]?tokens?|refresh[-_]?tokens?|tokens?|keys?|session(?:s|[-_]?ids?)?|signatures?|sigs?|auth(?:orization|orize|z)?|credentials?|secrets?|api[-_]?keys?|passwords?|passwds?|bearers?|jwts?|codes?|otps?|verification[-_]?codes?|csrf|xsrf|cookies?|ids?|uuids?|identifiers?)$/iu.test(
            decoded,
          );
        const redacted =
          (redactNext && !secretMarker) ||
          tokenLikePathSegment(segment) ||
          (!secretMarker && pathSegmentContainsSecretAssignment(decoded));
        redactNext = secretMarker;
        return redacted ? '[redacted]' : segment;
      })
      .join('/');
    return path.slice(0, ACTION_READ_FAILURE_PATH_LIMIT) || '/';
  } catch {
    return '';
  }
}

export function collectActionReadFailures(
  rawNetwork: readonly (Pick<
    NetworkEntry,
    'at' | 'method' | 'url' | 'status' | 'failed' | 'resourceType'
  > & { idlePolling?: boolean; requestId?: string })[],
  sinceMs: number,
  throughMs = Date.now(),
): ActionReadFailureSummary {
  const seen = new Set<string>();
  const items: ActionReadFailure[] = [];
  const requestStarts = new Map<
    string,
    Array<{ at: number; idlePolling: boolean }>
  >();
  let omitted = 0;
  for (const entry of rawNetwork) {
    const at = Date.parse(entry.at);
    const method = entry.method.trim().toUpperCase();
    const resourceType = entry.resourceType.toLowerCase();
    const requestKey = entry.requestId ?? `${method} ${entry.url}`;
    if (
      Number.isFinite(at) &&
      entry.status === null &&
      !entry.failed &&
      ['xhr', 'fetch'].includes(resourceType)
    ) {
      const starts = requestStarts.get(requestKey) ?? [];
      starts.push({ at, idlePolling: entry.idlePolling === true });
      requestStarts.set(requestKey, starts);
      continue;
    }
    let requestStart: { at: number; idlePolling: boolean } | undefined;
    if (entry.status !== null || entry.failed) {
      const starts = requestStarts.get(requestKey);
      const startIndex = starts?.findIndex((started) => started.at <= at) ?? -1;
      if (startIndex >= 0) requestStart = starts?.splice(startIndex, 1)[0];
    }
    const failedRead =
      (entry.failed && entry.status === null) ||
      (typeof entry.status === 'number' &&
        entry.status >= 400 &&
        entry.status <= 599);
    if (
      !Number.isFinite(at) ||
      at < sinceMs ||
      at > throughMs ||
      (method !== 'GET' && method !== 'HEAD' && method !== 'POST') ||
      !['xhr', 'fetch'].includes(resourceType) ||
      !failedRead ||
      requestStart === undefined ||
      requestStart.at < sinceMs ||
      requestStart.at > throughMs ||
      requestStart.idlePolling
    )
      continue;
    const path = safeReadFailurePath(entry.url);
    if (!path) continue;
    const key = `${method} ${path} ${entry.status ?? 'network'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (items.length >= ACTION_READ_FAILURE_LIMIT) {
      omitted++;
      continue;
    }
    items.push({
      method,
      path,
      status: typeof entry.status === 'number' ? entry.status : null,
    });
  }
  return { items, omitted };
}

/** Builds polling signatures from recent request starts and idle-period XHR/fetch. */
export function collectPollingSignatures(
  rawNetwork: readonly Pick<
    NetworkEntry,
    'at' | 'method' | 'url' | 'status' | 'failed' | 'resourceType'
  >[],
  idleSignatures?: ReadonlySet<string>,
  nowMs = Date.now(),
): Set<string> {
  const polling = new Set<string>();
  if (idleSignatures) {
    for (const sig of idleSignatures) {
      if (sig) polling.add(sig);
    }
  }
  const counts = new Map<string, number>();
  const cutoff = nowMs - POLLING_HISTORY_WINDOW_MS;
  for (const entry of rawNetwork) {
    // Strictly count only [REQ] initiation rows (status === null && !failed);
    // never double-count [REQ] + [200] or [REQ] + [FAILED] as 2 requests.
    if (entry.status !== null || entry.failed === true) continue;
    const method = (entry.method || '').toUpperCase();
    if (!method || method === 'OPTIONS' || method === 'HEAD') continue;
    if (
      entry.resourceType &&
      !['xhr', 'fetch', 'document'].includes(entry.resourceType.toLowerCase())
    ) {
      continue;
    }
    const ts = Date.parse(entry.at);
    if (!Number.isFinite(ts) || ts < cutoff) continue;
    const sig = normalizePollingSignature(method, entry.url);
    if (!sig) continue;
    const next = (counts.get(sig) ?? 0) + 1;
    counts.set(sig, next);
    if (next >= 2) {
      polling.add(sig);
    }
  }
  return polling;
}

function isSingleLineTextInputNode(
  node: BrowserSnapshot['nodes'][number] | null | undefined,
): boolean {
  if (!node || node.sensitive) return false;
  const role = (node.role || '').toLowerCase();
  if (role === 'textarea' || role === 'button' || role === 'link') return false;
  const inputType = (node.inputType || '').toLowerCase();
  if (inputType && !SINGLE_LINE_TEXT_INPUT_ROLES.has(inputType)) {
    return false;
  }
  return SINGLE_LINE_TEXT_INPUT_ROLES.has(role);
}

function isSearchButtonNode(
  node: BrowserSnapshot['nodes'][number] | null | undefined,
): boolean {
  if (!node || !node.visible || !node.enabled || node.sensitive) return false;
  if (node.role !== 'button') return false;
  const labelText = [
    node.name ?? '',
    node.text ?? '',
    node.iconHint?.text ?? '',
  ]
    .filter(Boolean)
    .join(' ');
  if (!labelText) return false;
  if (CLEAR_BUTTON_SEMANTIC_REGEX.test(labelText)) return false;
  return SEARCH_BUTTON_SEMANTIC_REGEX.test(labelText);
}

function findRelatedSearchButton(
  postSnapshot: BrowserSnapshot,
  inputNode: BrowserSnapshot['nodes'][number] | undefined,
): BrowserSnapshot['nodes'][number] | undefined {
  if (!inputNode) return undefined;
  const inputFrameId = inputNode.frameId ?? 'main';
  const related = postSnapshot.nodes.find(
    (node) =>
      (node.frameId ?? 'main') === inputFrameId &&
      node.relatedNodeId === inputNode.nodeId &&
      isSearchButtonNode(node),
  );
  if (related) return related;

  if (inputNode.enterButtonNodeId) {
    const enterButton = postSnapshot.nodes.find(
      (node) =>
        (node.frameId ?? 'main') === inputFrameId &&
        node.nodeId === inputNode.enterButtonNodeId &&
        isSearchButtonNode(node),
    );
    if (enterButton) return enterButton;
  }

  return undefined;
}

function sameOpenPages(
  pre: BrowserSnapshot['openPages'],
  post: BrowserSnapshot['openPages'],
): boolean {
  const before = pre ?? [];
  const after = post ?? [];
  if (before.length !== after.length) return false;
  for (let i = 0; i < before.length; i += 1) {
    const left = before[i]!;
    const right = after[i]!;
    if (
      left.pageId !== right.pageId ||
      left.active !== right.active ||
      left.displayUrl !== right.displayUrl ||
      Boolean(right.openedByAction)
    ) {
      return false;
    }
  }
  return true;
}

function requestContainsInputValue(
  request: Request,
  rawUrl: string,
  inputValue: string,
): boolean {
  if (inputValue.length < 1) return false;
  const encoded = encodeURIComponent(inputValue);
  const plusEncoded = encoded.replace(/%20/g, '+');
  const matches = (haystack: string): boolean =>
    haystack.includes(inputValue) ||
    haystack.includes(encoded) ||
    (plusEncoded !== encoded && haystack.includes(plusEncoded));
  if (matches(rawUrl)) return true;
  if (typeof request.postData === 'function') {
    try {
      const postData = request.postData();
      if (typeof postData === 'string' && postData.length > 0) {
        return matches(postData);
      }
    } catch {
      return false;
    }
  }
  return false;
}

async function waitForAbortableTimeout(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (ms <= 0 || signal?.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve) => {
      onAbort = () => resolve();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(resolve, ms);
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Element Plus 2.x multi-select `<el-cascader>` leaf nodes (`li.el-cascader-node`)
 * ignore clicks on the row text (`handleClick` runs `handleExpand()` when
 * `multiple=true`); only clicking the embedded `.el-checkbox` calls `handleCheck()`.
 * Non-leaf branches (`aria-haspopup="true"` or `.el-cascader-node__postfix`/`.arrow-right`)
 * and single-select leaf nodes (without `.el-checkbox`) keep clicking the `<li>` directly.
 */
async function resolveCascaderLeafCheckboxHandle(
  elementHandle: ElementHandle<SVGElement | HTMLElement>,
): Promise<ElementHandle<SVGElement | HTMLElement> | null> {
  if (typeof elementHandle.evaluateHandle !== 'function') return null;
  let handle: JSHandle<Element | null> | null = null;
  try {
    handle = await elementHandle.evaluateHandle((el) => {
      if (!el || typeof el.matches !== 'function') return null;
      if (!el.matches('.el-cascader-node:not(.is-disabled)')) return null;
      if (el.getAttribute('aria-disabled') === 'true') return null;
      // Non-leaf branches must keep clicking the <li> to expand their submenu.
      if (el.getAttribute('aria-haspopup') === 'true') return null;
      if (
        el.querySelector('.el-cascader-node__postfix,.arrow-right') !== null
      ) {
        return null;
      }
      const candidates = el.querySelectorAll(
        '.el-checkbox:not(.is-disabled),.el-checkbox__input:not(.is-disabled)',
      );
      for (const candidate of candidates) {
        if (candidate.closest('.el-cascader-node') !== el) continue;
        if (candidate.getAttribute('aria-disabled') === 'true') continue;
        if (
          candidate.closest('.el-checkbox.is-disabled,[aria-disabled="true"]')
        ) {
          continue;
        }
        const input = candidate.querySelector<HTMLInputElement>(
          'input[type="checkbox"]',
        );
        if (input?.disabled) continue;
        if (candidate.closest('[aria-hidden="true"]')) continue;
        const style = window.getComputedStyle(candidate);
        const rect = candidate.getBoundingClientRect();
        const checkVis = (
          candidate as Element & {
            checkVisibility?: (opts?: {
              checkOpacity?: boolean;
              checkVisibilityCSS?: boolean;
            }) => boolean;
          }
        ).checkVisibility;
        const renderedVisible =
          typeof checkVis === 'function'
            ? checkVis.call(candidate, {
                checkOpacity: true,
                checkVisibilityCSS: true,
              })
            : true;
        if (
          !renderedVisible ||
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.opacity === '0' ||
          rect.width <= 0 ||
          rect.height <= 0
        ) {
          continue;
        }
        return candidate;
      }
      return null;
    });
    const targetEl = handle.asElement() as ElementHandle<
      SVGElement | HTMLElement
    > | null;
    if (!targetEl) {
      await handle.dispose().catch(() => undefined);
      return null;
    }
    return targetEl;
  } catch {
    if (handle) await handle.dispose().catch(() => undefined);
    return null;
  }
}

export interface ExecutorContext {
  page: Page;
  pageId: string;
  getPage?: (pageId: string) => Page | undefined;
  stateVersion: number;
  currentSnapshot: BrowserSnapshot | null;
  policy: PolicyInterceptor;
  recorder: SessionRecorder;
  captureScreenshot: (page: Page) => Promise<Artifact>;
  waiter: WaitAndRecoveryManager;
  signal?: AbortSignal;
  onWritePhase?: BrowserExecuteToolOptions['onWritePhase'];
  collectOpenPages?: SnapshotOptions['collectOpenPages'];
  switchPage?: (
    pageId: string,
    options?: { signal?: AbortSignal | undefined },
  ) => Promise<SwitchPageResult>;
  reconcileActivePage?: () => { pageId: string; page: Page } | null;
  restoreActivePage?: (pageId: string) => boolean;
  privateAuthentication?: boolean | undefined;
  getIdlePollingSignatures?: (() => ReadonlySet<string>) | undefined;
}

function getTargetPage(ctx: ExecutorContext, pageId?: string): Page | null {
  if (!pageId) return isPageClosed(ctx.page) ? null : ctx.page;
  if (ctx.getPage) {
    const found = ctx.getPage(pageId);
    if (found) return isPageClosed(found) ? null : found;
  }
  return pageId === ctx.pageId && !isPageClosed(ctx.page) ? ctx.page : null;
}

function isBrowserDisconnected(
  ctx: ExecutorContext,
  page?: Page | null,
): boolean {
  const candidates = [page, ctx.page];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const contextFn = (candidate as { context?: unknown }).context;
    if (typeof contextFn !== 'function') continue;
    try {
      const context = (candidate as { context: () => unknown }).context() as
        { browser?: unknown } | null | undefined;
      if (!context || typeof context.browser !== 'function') continue;
      const browser = context.browser() as
        { isConnected?: unknown } | null | undefined;
      if (!browser || typeof browser.isConnected !== 'function') continue;
      if (!browser.isConnected()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function isTargetNotAllowedError(error: unknown): boolean {
  return (
    (error instanceof Error &&
      error.message === STABLE_REASON_CODES.TARGET_NOT_ALLOWED) ||
    (error as { code?: unknown } | null)?.code ===
      STABLE_REASON_CODES.TARGET_NOT_ALLOWED
  );
}

async function captureScreenshotSafely(
  ctx: ExecutorContext,
  page: Page,
): Promise<Artifact> {
  try {
    return await ctx.captureScreenshot(page);
  } catch (error) {
    if (
      ctx.signal?.aborted ||
      isBrowserDisconnected(ctx, page) ||
      isPageClosed(page) ||
      isTargetNotAllowedError(error)
    )
      throw error;
    // Page/driver errors may contain page data; expose only the fixed code.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(STABLE_REASON_CODES.CAPTURE_FAILED);
  }
}

function hasAnyLivePage(ctx: ExecutorContext): boolean {
  if (typeof ctx.reconcileActivePage === 'function') {
    const active = ctx.reconcileActivePage();
    return active !== null && !isPageClosed(active.page);
  }
  return !isPageClosed(ctx.page);
}

function missingPageReasonCode(
  ctx: ExecutorContext,
  requestedPageId?: string,
): StableReasonCode {
  if (isBrowserDisconnected(ctx) || !hasAnyLivePage(ctx)) {
    return STABLE_REASON_CODES.BROWSER_UNAVAILABLE;
  }
  if (requestedPageId && requestedPageId !== ctx.pageId) {
    return STABLE_REASON_CODES.TARGET_NOT_FOUND;
  }
  return STABLE_REASON_CODES.TARGET_NOT_FOUND;
}

function buildUnavailableSnapshot(ctx: ExecutorContext): BrowserSnapshot {
  const rawUrl = safePageUrl(ctx.page) || 'about:blank';
  const displayUrl =
    !ctx.privateAuthentication &&
    !ctx.policy.checkActivePageOrigin(rawUrl).allowed
      ? formatOriginSummaryUrl(rawUrl)
      : sanitizeUrl(rawUrl).slice(0, 8192);
  let viewport = { width: 1280, height: 720 };
  if (
    ctx.page &&
    typeof (ctx.page as { viewportSize?: unknown }).viewportSize === 'function'
  ) {
    try {
      viewport = ctx.page.viewportSize() || viewport;
    } catch {
      // Keep default viewport when the page/browser is already unavailable.
    }
  }
  return {
    snapshotId: randomUUID(),
    pageId: ctx.pageId,
    frameIds: ['main'],
    displayUrl,
    title: '',
    responseStatus: null,
    capturedAt: new Date().toISOString(),
    stateVersion: ctx.stateVersion,
    viewport: {
      width: Math.max(100, Math.min(10000, viewport.width)),
      height: Math.max(100, Math.min(10000, viewport.height)),
    },
    nodes: [],
    screenshotRef: null,
    networkSummary: [],
    consoleSummary: [],
    truncated: false,
    redacted: true,
  };
}

function checkActivePageOriginPolicy(
  ctx: ExecutorContext,
  page: Page | null | undefined,
): PolicyCheckResult {
  if (ctx.privateAuthentication) return { allowed: true };
  if (!page || isBrowserDisconnected(ctx, page) || isPageClosed(page)) {
    return { allowed: true };
  }
  return ctx.policy.checkActivePageOrigin(safePageUrl(page));
}

function checkCapturedSnapshotOriginPolicy(
  ctx: ExecutorContext,
  page: Page,
  snapshot: BrowserSnapshot,
): { allowed: boolean; reasonCode?: StableReasonCode; rawUrl?: string } {
  if (ctx.privateAuthentication) return { allowed: true };
  const liveUrl = safePageUrl(page);
  const liveCheck = ctx.policy.checkActivePageOrigin(liveUrl);
  if (!liveCheck.allowed) {
    return {
      allowed: false,
      reasonCode:
        liveCheck.reasonCode ?? STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
      rawUrl: liveUrl,
    };
  }
  const snapCheck = ctx.policy.checkActivePageOrigin(snapshot.displayUrl);
  if (!snapCheck.allowed) {
    return {
      allowed: false,
      reasonCode:
        snapCheck.reasonCode ?? STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
      rawUrl: snapshot.displayUrl,
    };
  }
  return { allowed: true };
}

function checkNavigatedUrlPolicy(
  ctx: ExecutorContext,
  url: string,
): PolicyCheckResult {
  if (ctx.privateAuthentication) return { allowed: true };
  const originCheck = ctx.policy.checkActivePageOrigin(url);
  if (!originCheck.allowed) return originCheck;
  if (/^https?:\/\//i.test(url)) {
    return ctx.policy.checkNavigationUrl(url);
  }
  return { allowed: true };
}

function buildCrossOriginDenialReason(
  displayUrl: string,
  reasonCode: StableReasonCode,
): string {
  if (reasonCode === STABLE_REASON_CODES.POLICY_DENIED) {
    return `当前活动页面（${displayUrl}）触发了运行策略限制，已拒绝执行该操作且不暴露页面内容。请调用 navigate 导航回允许范围内的地址，或使用 switch_page 切回允许范围内的标签页。`;
  }
  return `当前活动页面（${displayUrl}）已超出 allowedOrigins 允许范围，已拒绝执行该操作且不暴露跨源页面内容。请调用 navigate 导航回允许范围内的地址，或使用 switch_page 切回允许范围内的标签页。`;
}

async function captureBaselineOrSummarySnapshot(
  ctx: ExecutorContext,
  page: Page | null | undefined,
  pageId: string,
): Promise<BrowserSnapshot> {
  if (!page || isBrowserDisconnected(ctx, page) || isPageClosed(page)) {
    return buildUnavailableSnapshot(ctx);
  }
  const originCheck = checkActivePageOriginPolicy(ctx, page);
  if (!originCheck.allowed) {
    clearTrackedMainDocumentStatus(page);
    return buildOriginSummarySnapshot(page, {
      pageId,
      stateVersion: ctx.stateVersion,
      collectOpenPages: ctx.collectOpenPages,
    });
  }
  const captured = await captureBrowserSnapshot(page, {
    pageId,
    stateVersion: ctx.stateVersion,
    recorder: ctx.recorder,
    ...(ctx.collectOpenPages ? { collectOpenPages: ctx.collectOpenPages } : {}),
  }).catch(() => buildUnavailableSnapshot(ctx));
  const postCheck = checkCapturedSnapshotOriginPolicy(ctx, page, captured);
  if (!postCheck.allowed) {
    clearTrackedMainDocumentStatus(page);
    return buildOriginSummarySnapshot(page, {
      pageId,
      stateVersion: ctx.stateVersion,
      collectOpenPages: ctx.collectOpenPages,
      ...(postCheck.rawUrl ? { rawUrl: postCheck.rawUrl } : {}),
    });
  }
  return captured;
}

function checkNonActivePagePolicy(
  ctx: ExecutorContext,
  targetPage: Page,
  targetPageId: string,
  options: { allowBlank?: boolean } = {},
): { allowed: boolean; reasonCode?: StableReasonCode } {
  if (targetPageId === ctx.pageId) return { allowed: true };
  const url = safePageUrl(targetPage);
  if (options.allowBlank && (!url || url === 'about:blank')) {
    return { allowed: true };
  }
  const check = ctx.policy.checkNavigationUrl(url);
  if (!check.allowed) {
    return {
      allowed: false,
      reasonCode: check.reasonCode ?? STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
    };
  }
  return { allowed: true };
}

function interactionDialogAnswer(
  policy: PolicyInterceptor,
  page: Page,
  args: { onDialog?: 'accept' | 'dismiss'; promptText?: string },
  frame?: Frame,
): DialogAnswer | undefined {
  if (args.onDialog === 'dismiss') return { kind: 'dismiss' };
  if (args.onDialog !== 'accept') return undefined;
  return {
    kind: 'accept',
    // Playwright exposes the dialog's page, not its source frame. At least
    // check both the live page and the frame of the resolved action target.
    canAccept: () =>
      !policy.restrictsActivation(page.url()) &&
      (!frame ||
        (!frame.isDetached() && !policy.restrictsActivation(frame.url()))),
    ...(args.promptText !== undefined ? { promptText: args.promptText } : {}),
  };
}

/** Only the driver command, not its target checks, settle or snapshot, owns an answer. */
async function dispatchWithDialogAnswer<T>(
  ctx: ExecutorContext,
  page: Page,
  answer: DialogAnswer | undefined,
  dispatch: () => Promise<T>,
): Promise<T> {
  if (ctx.signal?.aborted) throw new Error(STABLE_REASON_CODES.USER_CANCELLED);
  const revoke =
    answer && ctx.recorder.answerDialogsWith(page, answer, ctx.signal);
  try {
    return await dispatch();
  } finally {
    revoke?.();
  }
}

type ResolvedTarget = Extract<
  Awaited<ReturnType<typeof resolveTarget>>,
  { status: 'resolved' }
>;

/** Policy hints are read from the current DOM, never from the model. */
export async function inspectedTargetMetadata(
  resolved: Pick<ResolvedTarget, 'elementHandle' | 'node'>,
  page: Pick<Page, 'url'>,
  /** Allowlisted pure-icon control (search, clear, ...) found by the snapshot. */
  pinnedIcon = false,
): Promise<ActionTargetMetadata> {
  const handle = resolved.elementHandle;
  const attr = (name: string): Promise<string | null> =>
    typeof handle.getAttribute === 'function'
      ? handle.getAttribute(name).catch(() => null)
      : Promise.resolve(null);
  const [href, formAction, formMethod, type, owner] = await Promise.all([
    attr('href'),
    attr('formaction'),
    attr('formmethod'),
    attr('type'),
    handle
      .evaluate((node) => {
        const form = node.closest('form');
        const anchor = node.closest('a[href]');
        const rawTag =
          typeof (node as { tagName?: unknown }).tagName === 'string'
            ? node.tagName.toLowerCase()
            : typeof (node as { localName?: unknown }).localName === 'string'
              ? (node as { localName: string }).localName.toLowerCase()
              : null;
        return {
          action: form?.getAttribute('action') ?? null,
          method: form?.getAttribute('method') ?? null,
          href: anchor?.getAttribute('href') ?? null,
          tagName: rawTag,
        };
      })
      .catch(() => ({ action: null, method: null, href: null, tagName: null })),
  ]);
  const absolute = (value: string | null) => {
    if (!value) return undefined;
    try {
      return new URL(value, page.url()).toString();
    } catch {
      return value;
    }
  };
  // Only an allowlisted icon is exempt: any other button-like element in a
  // mutating form may submit it from script.
  const canTriggerNativeFormSubmit =
    !pinnedIcon ||
    owner.tagName === null ||
    owner.tagName === 'button' ||
    owner.tagName === 'input' ||
    formAction !== null ||
    formMethod !== null;
  return {
    nodeId: resolved.node.nodeId,
    role: resolved.node.role,
    name: resolved.node.name,
    text: resolved.node.text,
    tag: resolved.node.role === 'button' ? 'button' : undefined,
    href: absolute(href ?? owner.href),
    actionUrl: absolute(formAction ?? owner.action),
    isDangerousMutation:
      canTriggerNativeFormSubmit &&
      ['post', 'put', 'patch', 'delete'].includes(
        (formMethod ?? owner.method ?? '').toLowerCase(),
      ) &&
      (type?.toLowerCase() === 'submit' || resolved.node.role === 'button'),
  };
}

type EnterButtonResolution =
  | { status: 'allowed'; metadata: ActionTargetMetadata }
  | { status: 'rejected'; reasonCode: StableReasonCode };

/**
 * A plain Enter is authorized exactly like clicking the button it activates.
 * The snapshot recorded that button; the live DOM must still resolve to the
 * same object, and the click policy must accept its current metadata. A
 * mismatch is a version conflict (the model's observation is stale), not a
 * policy refusal.
 */
async function inspectedEnterButton(
  ctx: ExecutorContext,
  page: Page,
  resolved: ResolvedTarget,
): Promise<EnterButtonResolution> {
  const snapshot = ctx.currentSnapshot;
  const buttonNodeId = resolved.node.enterButtonNodeId;
  if (!snapshot || !buttonNodeId)
    return {
      status: 'rejected',
      reasonCode: STABLE_REASON_CODES.POLICY_DENIED,
    };
  const buttonNode = snapshot.nodes.find(
    (node) =>
      node.nodeId === buttonNodeId && node.frameId === resolved.node.frameId,
  );
  if (!buttonNode)
    return {
      status: 'rejected',
      reasonCode: STABLE_REASON_CODES.VERSION_CONFLICT,
    };
  const snapshotButton = await snapshotNodeElement(
    page,
    snapshot.snapshotId,
    resolved.node.frameId,
    resolved.frame,
    buttonNodeId,
  );
  if (!snapshotButton)
    return {
      status: 'rejected',
      reasonCode: STABLE_REASON_CODES.VERSION_CONFLICT,
    };
  const liveButton = await snapshotEnterButton(
    page,
    snapshot.snapshotId,
    resolved.node.frameId,
    resolved.frame,
    resolved.elementHandle,
  );
  if (!liveButton) {
    await snapshotButton.dispose().catch(() => undefined);
    return {
      status: 'rejected',
      reasonCode: STABLE_REASON_CODES.VERSION_CONFLICT,
    };
  }
  try {
    const same = await liveButton.evaluate(
      (element, expected) => (expected as unknown) === element,
      snapshotButton,
    );
    if (!same)
      return {
        status: 'rejected',
        reasonCode: STABLE_REASON_CODES.VERSION_CONFLICT,
      };
    // Read the button's current accessible identity: a label that changed to
    // "删除" after the snapshot must still hit the destructive-keyword check.
    const live = await liveButton.evaluate((element) => {
      const tag = element.tagName.toLowerCase();
      const role =
        element.getAttribute('role') ||
        (tag === 'input' ? (element as HTMLInputElement).type : tag);
      const text = (element.textContent || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
      const name =
        element.getAttribute('aria-label') ||
        element.getAttribute('title') ||
        text.slice(0, 100) ||
        role;
      return {
        role: role.slice(0, 120),
        name: name.slice(0, 1000),
        text,
      };
    });
    const metadata = await inspectedTargetMetadata(
      { elementHandle: liveButton, node: { ...buttonNode, ...live } },
      page,
    );
    return { status: 'allowed', metadata };
  } finally {
    await snapshotButton.dispose().catch(() => undefined);
    await liveButton.dispose().catch(() => undefined);
  }
}

/**
 * Captures the observation of an action after the page stopped rearranging.
 * A snapshot taken while a validation message is still leaving its transition
 * shows a state the user never sees; when the cap is reached anyway the
 * observation says so instead of pretending to be settled.
 */
function inheritedResponseStatusOptions(
  currentSnapshot: BrowserSnapshot | null,
  page: Page,
  pageId: string | undefined,
): Pick<SnapshotOptions, 'lastResponseStatus'> {
  const fallback = resolveFallbackMainDocumentStatus(
    page,
    currentSnapshot,
    pageId,
  );
  return fallback !== undefined ? { lastResponseStatus: fallback } : {};
}

async function captureSettledSnapshot(
  ctx: {
    stateVersion: number;
    recorder: SessionRecorder;
    currentSnapshot?: BrowserSnapshot | null;
    collectOpenPages?: SnapshotOptions['collectOpenPages'];
  },
  page: Page,
  pageId: string,
  settled: { stable: boolean },
  options: Pick<
    SnapshotOptions,
    'lastResponseStatus' | 'onIncomplete' | 'prepare'
  > = {},
): Promise<BrowserSnapshot> {
  const statusFallback =
    'lastResponseStatus' in options
      ? {}
      : inheritedResponseStatusOptions(
          ctx.currentSnapshot ?? null,
          page,
          pageId,
        );
  return captureBrowserSnapshot(page, {
    ...statusFallback,
    ...options,
    pageId,
    stateVersion: ++ctx.stateVersion,
    recorder: ctx.recorder,
    ...(ctx.collectOpenPages ? { collectOpenPages: ctx.collectOpenPages } : {}),
    ...(settled.stable ? {} : { settled: false }),
  });
}

export class ToolExecutor {
  private readonly toolValidator = getRootValidator('tools');

  private finalizeResult(
    result: ToolResult,
    toolCall: ToolCall,
    snapshot: BrowserSnapshot,
  ): { result: ToolResult; snapshot: BrowserSnapshot } {
    if (result.status === 'succeeded') {
      const resultValidator = getToolResultValidator(toolCall.name);
      if (resultValidator && !resultValidator(result.data)) {
        const errorDetails =
          resultValidator.errors
            ?.map((e) => `${e.instancePath} ${e.message}`)
            .join(', ') || 'Schema violation';
        throw new Error(
          `Tool '${toolCall.name}' result data violated contract schema (${toolMetadata[toolCall.name]?.resultContract}): ${errorDetails}`,
        );
      }
    }

    const envelopeValidation = validateContract('ToolResult', result);
    if (!envelopeValidation.success) {
      const errorDetails = envelopeValidation.errors
        .map((e) => `${e.instancePath} ${e.message}`)
        .join(', ');
      throw new Error(
        `Generated ToolResult envelope violated contract schema: ${errorDetails}`,
      );
    }

    return { result, snapshot };
  }

  private async denyDriftedPage(
    requestId: string,
    actionId: string | null,
    toolCall: ToolCall,
    ctx: ExecutorContext,
    page: Page | null | undefined,
    pageId: string,
    reasonCode?: StableReasonCode,
    rawUrlOverride?: string,
  ): Promise<{ result: ToolResult; snapshot: BrowserSnapshot }> {
    if (page && !isPageClosed(page)) {
      clearTrackedMainDocumentStatus(page);
    }
    const code = reasonCode ?? STABLE_REASON_CODES.TARGET_NOT_ALLOWED;
    const summarySnapshot = await buildOriginSummarySnapshot(page, {
      pageId,
      stateVersion: ++ctx.stateVersion,
      collectOpenPages: ctx.collectOpenPages,
      ...(rawUrlOverride ? { rawUrl: rawUrlOverride } : {}),
    });
    const reason = buildCrossOriginDenialReason(
      summarySnapshot.displayUrl,
      code,
    );
    return this.finalizeResult(
      {
        requestId,
        actionId,
        status: 'denied',
        // SAFETY: { reason, snapshot } is JSON-serializable; ToolResult types data as JsonValue.
        data: {
          reason,
          snapshot: summarySnapshot,
        } as unknown as JsonValue,
        reasonCode: code,
        evidenceRefs: [],
      },
      toolCall,
      summarySnapshot,
    );
  }

  /**
   * Validates and executes a ToolCall on the active browser session.
   */
  public async execute(
    toolCall: ToolCall,
    ctx: ExecutorContext,
  ): Promise<{ result: ToolResult; snapshot: BrowserSnapshot }> {
    const requestId = randomUUID();

    // 1. Check AbortSignal upfront
    if (ctx.signal?.aborted) {
      const snapshot =
        ctx.currentSnapshot ||
        (await captureBaselineOrSummarySnapshot(ctx, ctx.page, ctx.pageId));
      return this.finalizeResult(
        {
          requestId,
          actionId: null,
          status: 'cancelled',
          // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
          data: snapshot as unknown as JsonValue,
          reasonCode: STABLE_REASON_CODES.USER_CANCELLED,
          evidenceRefs: [],
        },
        toolCall,
        snapshot,
      );
    }

    // 2. Prohibited Tools Gate
    const toolName = (toolCall as { name: string }).name;
    const prohibited = new Set([
      'evaluate',
      'eval',
      'exec',
      'shell',
      'read_file',
      'write_file',
    ]);
    if (prohibited.has(toolName as string)) {
      const snapshot =
        ctx.currentSnapshot ||
        (await captureBaselineOrSummarySnapshot(ctx, ctx.page, ctx.pageId));
      return this.finalizeResult(
        {
          requestId,
          actionId: null,
          status: 'denied',
          // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
          data: snapshot as unknown as JsonValue,
          reasonCode: STABLE_REASON_CODES.POLICY_DENIED,
          evidenceRefs: [],
        },
        toolCall,
        snapshot,
      );
    }

    // 3. Schema Validation via @localqa/contracts
    const isValid = this.toolValidator(toolCall);
    if (!isValid) {
      const snapshot =
        ctx.currentSnapshot ||
        (await captureBaselineOrSummarySnapshot(ctx, ctx.page, ctx.pageId));
      return this.finalizeResult(
        {
          requestId,
          actionId: null,
          status: 'failed',
          // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
          data: snapshot as unknown as JsonValue,
          reasonCode: STABLE_REASON_CODES.VALIDATION_ERROR,
          evidenceRefs: [],
        },
        toolCall,
        snapshot,
      );
    }

    // Ensure we have a fresh baseline snapshot for target-based tools
    if (!ctx.currentSnapshot) {
      ctx.currentSnapshot = await captureBaselineOrSummarySnapshot(
        ctx,
        ctx.page,
        ctx.pageId,
      );
    }

    const actionId = randomUUID();

    // Apply the common policy to every tool, not just click/type/navigation.
    const generalPolicy = ctx.policy.checkAction(
      toolCall,
      undefined,
      safePageUrl(ctx.page),
    );
    if (!generalPolicy.allowed) {
      return this.finalizeResult(
        {
          requestId,
          actionId,
          status: 'denied',
          data: ctx.currentSnapshot as unknown as JsonValue,
          reasonCode:
            generalPolicy.reasonCode ?? STABLE_REASON_CODES.POLICY_DENIED,
          evidenceRefs: [],
        },
        toolCall,
        ctx.currentSnapshot,
      );
    }

    let writeNetwork: WriteNetworkWatch | undefined;
    let writeDom: WriteDomSettle | undefined;
    let writeReplies:
      ReturnType<SessionRecorder['watchWriteDialogReplies']> | undefined;
    let networkCheckpoint: number | undefined;
    const beginWriteDispatch = (page: Page) => {
      if (!ctx.onWritePhase) return;
      if (ctx.signal?.aborted)
        throw new Error(STABLE_REASON_CODES.USER_CANCELLED);
      // Trusted opt-in from the grant, never inferred from the tool name.
      // Subscriptions precede the first driver command that can send input.
      writeNetwork ??= ctx.waiter.watchWriteNetwork(page);
      writeReplies ??= ctx.recorder.watchWriteDialogReplies(page);
      ctx.onWritePhase('dispatching');
    };
    const beginActionDomSettle = (page: Page) =>
      !ctx.onWritePhase
        ? ctx.waiter.beginDomSettle(page)
        : ctx.waiter
            .beginWriteDomSettle(page, {
              signal: ctx.signal,
              replacementDocument: () => {
                const replacement = writeNetwork?.replacementDocument();
                if (
                  replacement &&
                  ctx.policy.checkNavigationUrl(replacement.request.url())
                    .allowed
                )
                  return replacement;
                return undefined;
              },
            })
            .then((dom) => (writeDom = dom));
    const settleTracked = async (
      network: WriteNetworkWatch,
      dom: {
        settle: (signal?: AbortSignal) => Promise<DomSettleResult>;
      },
    ) => {
      networkCheckpoint = await network.settle(ctx.signal);
      return dom.settle(ctx.signal);
    };
    const settleWrite = (dom: {
      settle: (signal?: AbortSignal) => Promise<DomSettleResult>;
    }) =>
      writeNetwork ? settleTracked(writeNetwork, dom) : dom.settle(ctx.signal);
    let writeUnconfirmed = false;
    const captureTrackedSnapshot = async (
      page: Page,
      pageId: string,
      settled: DomSettleResult,
      network: WriteNetworkWatch,
      dom: WriteDomSettle,
    ) => {
      const take = async (
        state: DomSettleResult,
        prepare?: SnapshotOptions['prepare'],
      ) => {
        let incomplete = false;
        const snapshot = await captureSettledSnapshot(
          ctx,
          page,
          pageId,
          state,
          {
            ...(prepare ? { prepare } : {}),
            onIncomplete: () => {
              incomplete = true;
            },
          },
        );
        return { snapshot, incomplete };
      };
      const provesWriteObservation = async (
        observation: Awaited<ReturnType<typeof take>>,
        state: DomSettleResult,
      ) =>
        state.stable &&
        !state.observationFailed &&
        !observation.incomplete &&
        network.isConfirmed(networkCheckpoint) &&
        (await dom.verify()) &&
        network.isConfirmed(networkCheckpoint) &&
        network.isObservationReady(networkCheckpoint);
      // Take the usual first observation even on a settle cap (diagnostic
      // evidence). A late or incomplete capture cannot itself prove success.
      let observation = await take(settled);
      let proven = await provesWriteObservation(observation, settled);
      const deadline = dom.deadline();
      if (
        !proven &&
        networkCheckpoint !== undefined &&
        !ctx.signal?.aborted &&
        performance.now() < deadline
      ) {
        // A new request/commit or a document change may have invalidated the
        // first snapshot. Re-observe once, without issuing another input or
        // starting a fresh network/DOM time budget.
        networkCheckpoint = await network.settle(ctx.signal, deadline);
        if (networkCheckpoint !== undefined) {
          const next = await dom.settle(ctx.signal);
          if (
            next.stable &&
            !next.observationFailed &&
            performance.now() < deadline &&
            !ctx.signal?.aborted
          ) {
            let active = true;
            const staged: { publication?: SnapshotPublication } = {};
            const retry = await beforeWriteDeadline(
              take(next, {
                assertActive: () => {
                  if (
                    !active ||
                    ctx.signal?.aborted ||
                    performance.now() >= deadline
                  )
                    throw new Error('Write observation deadline reached');
                },
                prepared: (publication) => {
                  if (active) staged.publication = publication;
                  else publication.discard();
                },
              }).catch(() => undefined),
              deadline,
              ctx.signal,
            );
            active = false;
            if (
              retry &&
              staged.publication &&
              !ctx.signal?.aborted &&
              performance.now() < deadline
            ) {
              // Accept once, after the bounded capture. Even if the final
              // proof fails, this observation is the diagnostic we return;
              // only it may drain diagnostics and publish its witnesses.
              staged.publication.accept();
              // Recapture must not throw away the native dialog/download
              // evidence already drained by the first observation.
              const dialogs = [
                ...(observation.snapshot.dialogs ?? []),
                ...(retry.snapshot.dialogs ?? []),
              ];
              const downloads = [
                ...(observation.snapshot.downloads ?? []),
                ...(retry.snapshot.downloads ?? []),
              ];
              if (dialogs.length) retry.snapshot.dialogs = dialogs.slice(-10);
              if (downloads.length)
                retry.snapshot.downloads = downloads.slice(-10);
              observation = retry;
              proven = await provesWriteObservation(observation, next);
            } else staged.publication?.discard();
          }
        }
      }
      writeUnconfirmed ||= !network.isConfirmed(networkCheckpoint);
      if (!proven) observation.snapshot.settled = false;
      // The probe remains alive through both snapshot and proof. Cleanup
      // uses that probe's existing deadline/signal, even after a re-arm.
      await dom.stop();
      return observation.snapshot;
    };
    const captureWriteSnapshot = (
      page: Page,
      pageId: string,
      settled: DomSettleResult,
    ) =>
      writeNetwork && writeDom
        ? captureTrackedSnapshot(page, pageId, settled, writeNetwork, writeDom)
        : captureSettledSnapshot(ctx, page, pageId, settled);
    const finalizeWriteResult = (
      result: ToolResult,
      snapshot: BrowserSnapshot,
    ) => {
      const finalized = this.finalizeResult(result, toolCall, snapshot);
      if (
        result.status === 'succeeded' &&
        writeNetwork &&
        (writeUnconfirmed ||
          ctx.signal?.aborted ||
          !writeNetwork.isConfirmed(networkCheckpoint) ||
          !writeReplies?.isConfirmed())
      )
        ctx.onWritePhase?.('unconfirmed');
      return finalized;
    };

    try {
      // 4. Dispatch Tool Execution
      switch (toolCall.name) {
        case 'observe': {
          if (isBrowserDisconnected(ctx)) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot,
            );
          }
          const targetPageId = toolCall.args?.pageId || ctx.pageId;
          const targetPage = getTargetPage(ctx, toolCall.args?.pageId);
          if (!targetPage) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: missingPageReasonCode(ctx, toolCall.args?.pageId),
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot,
            );
          }
          if (isBrowserDisconnected(ctx, targetPage)) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot,
            );
          }

          const pagePolicy = checkNonActivePagePolicy(
            ctx,
            targetPage,
            targetPageId,
            { allowBlank: true },
          );
          if (!pagePolicy.allowed) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'denied',
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  pagePolicy.reasonCode ??
                  STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot,
            );
          }

          const observeOriginCheck = checkActivePageOriginPolicy(
            ctx,
            targetPage,
          );
          if (!observeOriginCheck.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              targetPageId,
              observeOriginCheck.reasonCode,
            );
          }

          const snapshot = await captureBrowserSnapshot(targetPage, {
            pageId: targetPageId,
            stateVersion: ++ctx.stateVersion,
            recorder: ctx.recorder,
            ...(ctx.collectOpenPages
              ? { collectOpenPages: ctx.collectOpenPages }
              : {}),
            ...inheritedResponseStatusOptions(
              ctx.currentSnapshot,
              targetPage,
              targetPageId,
            ),
          });
          if (
            isBrowserDisconnected(ctx, targetPage) ||
            (isPageClosed(targetPage) && !hasAnyLivePage(ctx))
          ) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot,
            );
          }
          if (isPageClosed(targetPage)) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot,
            );
          }
          const postObserveOrigin = checkCapturedSnapshotOriginPolicy(
            ctx,
            targetPage,
            snapshot,
          );
          if (!postObserveOrigin.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              targetPageId,
              postObserveOrigin.reasonCode,
              postObserveOrigin.rawUrl,
            );
          }
          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: snapshot as unknown as JsonValue,
              reasonCode: null,
              evidenceRefs: [],
            },
            toolCall,
            snapshot,
          );
        }

        case 'switch_page': {
          const { pageId } = toolCall.args;
          if (!ctx.switchPage) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot,
            );
          }

          const switched = await ctx.switchPage(
            pageId,
            ctx.signal ? { signal: ctx.signal } : undefined,
          );
          if (switched.status !== 'succeeded') {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: switched.status,
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: switched.reasonCode,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot,
            );
          }

          let snapshot: BrowserSnapshot;
          try {
            snapshot = await captureBrowserSnapshot(switched.page, {
              pageId: switched.pageId,
              stateVersion: ++ctx.stateVersion,
              recorder: ctx.recorder,
              ...(ctx.collectOpenPages
                ? { collectOpenPages: ctx.collectOpenPages }
                : {}),
              ...inheritedResponseStatusOptions(
                ctx.currentSnapshot,
                switched.page,
                switched.pageId,
              ),
            });
          } catch (captureErr) {
            if (
              !ctx.signal?.aborted &&
              isTargetClosedError(captureErr) &&
              isPageClosed(switched.page)
            ) {
              ctx.reconcileActivePage?.();
              return this.finalizeResult(
                {
                  requestId,
                  actionId,
                  status: 'failed',
                  data: ctx.currentSnapshot as unknown as JsonValue,
                  reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
                  evidenceRefs: [],
                },
                toolCall,
                ctx.currentSnapshot,
              );
            }
            throw captureErr;
          }

          const postUrl = safePageUrl(switched.page);
          const postCheck = ctx.policy.checkNavigationUrl(postUrl);
          const snapshotUrlCheck = postCheck.allowed
            ? ctx.policy.checkNavigationUrl(snapshot.displayUrl)
            : postCheck;
          if (!postCheck.allowed || !snapshotUrlCheck.allowed) {
            ctx.restoreActivePage?.(switched.previousPageId);
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'denied',
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  (!postCheck.allowed
                    ? postCheck.reasonCode
                    : snapshotUrlCheck.reasonCode) ??
                  STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot,
            );
          }

          ctx.waiter.recordStateChange('switch_page', switched.pageId);
          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: ctx.signal?.aborted ? 'cancelled' : 'succeeded',
              data: snapshot as unknown as JsonValue,
              reasonCode: ctx.signal?.aborted
                ? STABLE_REASON_CODES.USER_CANCELLED
                : null,
              evidenceRefs: [],
            },
            toolCall,
            snapshot,
          );
        }

        case 'navigate': {
          const { url } = toolCall.args;
          const policyCheck = ctx.policy.checkNavigationUrl(url);
          if (!policyCheck.allowed) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'denied',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  policyCheck.reasonCode || STABLE_REASON_CODES.POLICY_DENIED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot,
            );
          }

          // A first paint mounts the app and then fetches its config, so the
          // observation is taken only once the page has stopped rearranging.
          // The network watch is installed *before* navigating (the bootstrap
          // request can start while the document is still parsing); the DOM
          // observer must be installed after it, on the new document — a handle
          // taken earlier dies with the old one. Without this the observation
          // described a half-drawn shell whose nodes were replaced a moment
          // later, which cost the 66 run a stale-snapshot conflict on its first
          // click. The cap is longer than an action's because first paint
          // legitimately takes 1–2 s.
          const network = ctx.waiter.watchNetwork(ctx.page);
          const previousUrl = ctx.page.url();
          const navGenBefore = getTrackedMainDocumentGeneration(ctx.page);
          let navGenAfterGoto = navGenBefore;
          let response: Awaited<ReturnType<typeof ctx.waiter.navigate>> = null;
          let responseStatus: number | null;
          let settled: { stable: boolean; waitedMs: number };
          try {
            try {
              response = await dispatchWithDialogAnswer(
                ctx,
                ctx.page,
                { kind: 'navigate' },
                () =>
                  ctx.waiter.navigate(ctx.page, url, { signal: ctx.signal }),
              );
            } catch (navErr) {
              clearTrackedMainDocumentStatus(ctx.page);
              throw navErr;
            }
            const landedCheck = checkNavigatedUrlPolicy(
              ctx,
              safePageUrl(ctx.page),
            );
            if (!landedCheck.allowed) {
              return await this.denyDriftedPage(
                requestId,
                actionId,
                toolCall,
                ctx,
                ctx.page,
                ctx.pageId,
                landedCheck.reasonCode,
              );
            }
            responseStatus = response ? response.status() : null;
            navGenAfterGoto = getTrackedMainDocumentGeneration(ctx.page);
            if (responseStatus !== null && navGenAfterGoto === navGenBefore) {
              recordTrackedMainDocumentStatus(
                ctx.page,
                ctx.page.url(),
                responseStatus,
              );
              navGenAfterGoto = getTrackedMainDocumentGeneration(ctx.page);
            }
            const domSettle = await ctx.waiter.beginDomSettle(ctx.page, {
              quietMs: 300,
              maxMs: 3000,
              network,
            });
            try {
              settled = await domSettle.settle(ctx.signal);
            } finally {
              await domSettle.stop();
            }
          } finally {
            network.stop();
          }

          // Navigation may follow redirects or script jumps during settle.
          // Re-check the URL that actually loaded without reading cross-origin DOM.
          const finalUrl = safePageUrl(ctx.page);
          const navigatedDuringSettle =
            getTrackedMainDocumentGeneration(ctx.page) > navGenAfterGoto ||
            !isTrackedMainDocumentResponseCurrent(ctx.page, response);
          const sameDocumentHashNav =
            responseStatus === null &&
            url.includes('#') &&
            normalizeMainDocumentUrl(previousUrl) !== null &&
            normalizeMainDocumentUrl(previousUrl) ===
              normalizeMainDocumentUrl(finalUrl);
          const navigationStatusOptions: Pick<
            SnapshotOptions,
            'lastResponseStatus'
          > = navigatedDuringSettle
            ? {}
            : responseStatus !== null
              ? { lastResponseStatus: responseStatus }
              : sameDocumentHashNav
                ? inheritedResponseStatusOptions(
                    ctx.currentSnapshot,
                    ctx.page,
                    ctx.pageId,
                  )
                : { lastResponseStatus: null };
          const finalCheck = checkNavigatedUrlPolicy(ctx, finalUrl);
          if (!finalCheck.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              ctx.page,
              ctx.pageId,
              finalCheck.reasonCode,
              finalUrl,
            );
          }

          const snapshot = await captureSettledSnapshot(
            ctx,
            ctx.page,
            ctx.pageId,
            settled,
            navigationStatusOptions,
          );
          const postCaptureLive = checkNavigatedUrlPolicy(
            ctx,
            safePageUrl(ctx.page),
          );
          const postCaptureSnap = postCaptureLive.allowed
            ? checkNavigatedUrlPolicy(ctx, snapshot.displayUrl)
            : postCaptureLive;
          if (!postCaptureLive.allowed || !postCaptureSnap.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              ctx.page,
              ctx.pageId,
              (!postCaptureLive.allowed
                ? postCaptureLive.reasonCode
                : postCaptureSnap.reasonCode) ??
                STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
              !postCaptureLive.allowed
                ? safePageUrl(ctx.page)
                : snapshot.displayUrl,
            );
          }

          // Check action repetition loop
          const fingerprint = ctx.waiter.computeFingerprint(snapshot);
          ctx.waiter.recordAction('navigate', url, fingerprint);

          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: snapshot as unknown as JsonValue,
              reasonCode: null,
              evidenceRefs: [],
            },
            toolCall,
            snapshot,
          );
        }

        case 'click': {
          const { target } = toolCall.args;
          const targetPage = getTargetPage(ctx, target.pageId);
          if (!targetPage) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const clickPagePolicy = checkNonActivePagePolicy(
            ctx,
            targetPage,
            target.pageId,
          );
          if (!clickPagePolicy.allowed) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'denied',
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  clickPagePolicy.reasonCode ??
                  STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const clickOriginCheck = checkActivePageOriginPolicy(ctx, targetPage);
          if (!clickOriginCheck.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              target.pageId,
              clickOriginCheck.reasonCode,
            );
          }

          const resolved = await resolveTarget(
            targetPage,
            target,
            ctx.currentSnapshot!,
            { pointerAction: true },
          );
          if (resolved.status === 'rejected') {
            return this.finalizeResult(
              markPreDispatchVersionConflict({
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: resolved.reasonCode,
                evidenceRefs: [],
              }),
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          // Policy check on target
          const policyCheck = ctx.policy.checkAction(
            toolCall,
            await inspectedTargetMetadata(
              resolved,
              targetPage,
              snapshotIsPinnedIconButton(
                ctx.currentSnapshot,
                resolved.node.frameId,
                resolved.node.nodeId,
              ),
            ),
            targetPage.url(),
          );

          if (!policyCheck.allowed) {
            await resolved.pointerHandle?.dispose().catch(() => undefined);
            await resolved.elementHandle.dispose().catch(() => undefined);
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'denied',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  policyCheck.reasonCode || STABLE_REASON_CODES.POLICY_DENIED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          // Capture pre-click fingerprint before dispatch so loop protection can
          // distinguish inert repeats from real state transitions.
          const preClickFingerprint = ctx.currentSnapshot
            ? ctx.waiter.computeFingerprint(ctx.currentSnapshot)
            : null;
          // Non-tracked clicks keep their original first-response wait.
          const networkSettle = ctx.onWritePhase
            ? undefined
            : ctx.waiter.beginNetworkSettle(targetPage);
          const domSettle = await beginActionDomSettle(targetPage);
          let settled: DomSettleResult;
          let closedWithFallback: { pageId: string; page: Page } | null = null;
          let cascaderCheckboxHandle: ElementHandle<
            SVGElement | HTMLElement
          > | null = null;
          try {
            try {
              // Detect inert repeats before dispatch. Previously the third
              // click happened but was reported failed after the fact.
              if (preClickFingerprint !== null)
                ctx.waiter.assertActionPermitted(
                  'click',
                  target.nodeId,
                  preClickFingerprint,
                );
              if (
                resolved.node.role === 'menuitem' ||
                resolved.node.role === 'option' ||
                resolved.node.role === 'treeitem' ||
                resolved.node.role === 'listitem'
              ) {
                cascaderCheckboxHandle =
                  await resolveCascaderLeafCheckboxHandle(
                    resolved.elementHandle,
                  );
              }
              const clickHandle =
                cascaderCheckboxHandle ??
                resolved.pointerHandle ??
                resolved.elementHandle;
              const position = ['combobox', 'text'].includes(resolved.node.role)
                ? await fieldClickPosition(clickHandle)
                : null;
              await dispatchWithDialogAnswer(
                ctx,
                targetPage,
                interactionDialogAnswer(
                  ctx.policy,
                  targetPage,
                  toolCall.args,
                  resolved.frame,
                ),
                () => {
                  beginWriteDispatch(targetPage);
                  return clickHandle.click({
                    timeout: 15000,
                    ...(position ? { position } : {}),
                  });
                },
              );
            } catch (clickErr) {
              if (
                !ctx.signal?.aborted &&
                isTargetClosedError(clickErr) &&
                isPageClosed(targetPage)
              ) {
                const active = ctx.reconcileActivePage?.();
                if (
                  active &&
                  !isPageClosed(active.page) &&
                  active.page !== targetPage
                ) {
                  closedWithFallback = active;
                } else {
                  throw clickErr;
                }
              } else {
                throw clickErr;
              }
            } finally {
              if (cascaderCheckboxHandle) {
                await cascaderCheckboxHandle.dispose().catch(() => undefined);
              }
              await resolved.pointerHandle?.dispose().catch(() => undefined);
              await resolved.elementHandle.dispose().catch(() => undefined);
            }
            if (!closedWithFallback && isPageClosed(targetPage)) {
              const active = ctx.reconcileActivePage?.();
              if (
                active &&
                !isPageClosed(active.page) &&
                active.page !== targetPage
              ) {
                closedWithFallback = active;
              }
            }
            if (closedWithFallback) {
              if (ctx.onWritePhase) writeUnconfirmed = true;
              settled = { stable: true, waitedMs: 0 };
            } else {
              try {
                if (!ctx.signal?.aborted)
                  await networkSettle?.settle(ctx.signal);
                settled = await settleWrite(domSettle);
              } catch (settleErr) {
                if (
                  !ctx.signal?.aborted &&
                  isTargetClosedError(settleErr) &&
                  isPageClosed(targetPage)
                ) {
                  const active = ctx.reconcileActivePage?.();
                  if (
                    active &&
                    !isPageClosed(active.page) &&
                    active.page !== targetPage
                  ) {
                    closedWithFallback = active;
                    if (ctx.onWritePhase) writeUnconfirmed = true;
                    settled = { stable: true, waitedMs: 0 };
                  } else {
                    throw settleErr;
                  }
                } else {
                  throw settleErr;
                }
              }
            }
          } finally {
            networkSettle?.stop();
            if (!writeDom) await domSettle.stop().catch(() => undefined);
          }

          if (!closedWithFallback && isPageClosed(targetPage)) {
            const active = ctx.reconcileActivePage?.();
            if (
              active &&
              !isPageClosed(active.page) &&
              active.page !== targetPage
            ) {
              closedWithFallback = active;
              if (ctx.onWritePhase) writeUnconfirmed = true;
            }
          }

          const clickSnapshotPage = closedWithFallback
            ? closedWithFallback.page
            : targetPage;
          const clickSnapshotPageId = closedWithFallback
            ? closedWithFallback.pageId
            : target.pageId;
          const postClickOrigin = checkActivePageOriginPolicy(
            ctx,
            clickSnapshotPage,
          );
          if (!postClickOrigin.allowed) {
            if (writeDom) {
              await writeDom.stop().catch(() => undefined);
              writeDom = undefined;
            }
            if (writeNetwork) ctx.onWritePhase?.('unconfirmed');
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              clickSnapshotPage,
              clickSnapshotPageId,
              postClickOrigin.reasonCode,
            );
          }

          let snapshot: BrowserSnapshot;
          if (closedWithFallback) {
            if (writeDom) {
              await writeDom.stop().catch(() => undefined);
              writeDom = undefined;
            }
            snapshot = await captureSettledSnapshot(
              ctx,
              closedWithFallback.page,
              closedWithFallback.pageId,
              { stable: true },
            );
            const postCaptureClickOrigin = checkCapturedSnapshotOriginPolicy(
              ctx,
              closedWithFallback.page,
              snapshot,
            );
            if (!postCaptureClickOrigin.allowed) {
              if (writeNetwork) ctx.onWritePhase?.('unconfirmed');
              return this.denyDriftedPage(
                requestId,
                actionId,
                toolCall,
                ctx,
                closedWithFallback.page,
                closedWithFallback.pageId,
                postCaptureClickOrigin.reasonCode,
                postCaptureClickOrigin.rawUrl,
              );
            }
            ctx.waiter.recordStateChange('click', target.nodeId);
          } else {
            snapshot = await captureWriteSnapshot(
              targetPage,
              target.pageId,
              settled,
            );
            const postCaptureClickOrigin = checkCapturedSnapshotOriginPolicy(
              ctx,
              targetPage,
              snapshot,
            );
            if (!postCaptureClickOrigin.allowed) {
              if (writeNetwork) ctx.onWritePhase?.('unconfirmed');
              return this.denyDriftedPage(
                requestId,
                actionId,
                toolCall,
                ctx,
                targetPage,
                target.pageId,
                postCaptureClickOrigin.reasonCode,
                postCaptureClickOrigin.rawUrl,
              );
            }
            const postClickFingerprint =
              ctx.waiter.computeFingerprint(snapshot);
            ctx.waiter.recordActionCompleted(
              'click',
              target.nodeId,
              preClickFingerprint ?? postClickFingerprint,
              postClickFingerprint,
            );
          }

          return finalizeWriteResult(
            {
              requestId,
              actionId,
              // Cancellation during dispatch does not undo a browser-side
              // click. Preserve a non-null actionId for ambiguous outcomes.
              status: ctx.signal?.aborted ? 'cancelled' : 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: snapshot as unknown as JsonValue,
              reasonCode: ctx.signal?.aborted
                ? STABLE_REASON_CODES.USER_CANCELLED
                : null,
              evidenceRefs: [],
            },
            snapshot,
          );
        }

        case 'hover': {
          // Hovering opens menus and tooltips; it submits nothing, so the
          // mutation checks a click gets do not apply.
          const { target } = toolCall.args;
          const targetPage = getTargetPage(ctx, target.pageId);
          if (targetPage) {
            const hoverPagePolicy = checkNonActivePagePolicy(
              ctx,
              targetPage,
              target.pageId,
            );
            if (!hoverPagePolicy.allowed) {
              return this.finalizeResult(
                {
                  requestId,
                  actionId,
                  status: 'denied',
                  data: ctx.currentSnapshot as unknown as JsonValue,
                  reasonCode:
                    hoverPagePolicy.reasonCode ??
                    STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
                  evidenceRefs: [],
                },
                toolCall,
                ctx.currentSnapshot!,
              );
            }
            const hoverOriginCheck = checkActivePageOriginPolicy(
              ctx,
              targetPage,
            );
            if (!hoverOriginCheck.allowed) {
              return this.denyDriftedPage(
                requestId,
                actionId,
                toolCall,
                ctx,
                targetPage,
                target.pageId,
                hoverOriginCheck.reasonCode,
              );
            }
          }
          const resolved = targetPage
            ? await resolveTarget(targetPage, target, ctx.currentSnapshot!, {
                pointerAction: true,
              })
            : null;
          if (!targetPage || !resolved || resolved.status === 'rejected') {
            return this.finalizeResult(
              markPreDispatchVersionConflict({
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  resolved?.status === 'rejected'
                    ? resolved.reasonCode
                    : STABLE_REASON_CODES.TARGET_NOT_FOUND,
                evidenceRefs: [],
              }),
              toolCall,
              ctx.currentSnapshot!,
            );
          }
          const hoverTargetKey = JSON.stringify([
            target.pageId,
            target.frameId ?? 'main',
            target.nodeId,
          ]);
          const preHoverFingerprint = ctx.currentSnapshot
            ? ctx.waiter.computeFingerprint(ctx.currentSnapshot)
            : null;
          const domSettle = await ctx.waiter.beginDomSettle(targetPage);
          let settled: { stable: boolean; waitedMs: number };
          try {
            try {
              if (preHoverFingerprint !== null)
                ctx.waiter.assertActionPermitted(
                  'hover',
                  hoverTargetKey,
                  preHoverFingerprint,
                );
              if (ctx.signal?.aborted)
                throw new Error(STABLE_REASON_CODES.USER_CANCELLED);
              await (resolved.pointerHandle ?? resolved.elementHandle).hover({
                timeout: 15000,
              });
            } finally {
              await resolved.pointerHandle?.dispose().catch(() => undefined);
              await resolved.elementHandle.dispose().catch(() => undefined);
            }
            settled = await domSettle.settle(ctx.signal);
          } finally {
            await domSettle.stop();
          }
          const postHoverOrigin = checkActivePageOriginPolicy(ctx, targetPage);
          if (!postHoverOrigin.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              target.pageId,
              postHoverOrigin.reasonCode,
            );
          }
          const snapshot = await captureSettledSnapshot(
            ctx,
            targetPage,
            target.pageId,
            settled,
          );
          const postHoverCaptureOrigin = checkCapturedSnapshotOriginPolicy(
            ctx,
            targetPage,
            snapshot,
          );
          if (!postHoverCaptureOrigin.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              target.pageId,
              postHoverCaptureOrigin.reasonCode,
              postHoverCaptureOrigin.rawUrl,
            );
          }
          const postHoverFingerprint = ctx.waiter.computeFingerprint(snapshot);
          ctx.waiter.recordActionCompleted(
            'hover',
            hoverTargetKey,
            preHoverFingerprint ?? postHoverFingerprint,
            postHoverFingerprint,
          );
          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: ctx.signal?.aborted ? 'cancelled' : 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: snapshot as unknown as JsonValue,
              reasonCode: ctx.signal?.aborted
                ? STABLE_REASON_CODES.USER_CANCELLED
                : null,
              evidenceRefs: [],
            },
            toolCall,
            snapshot,
          );
        }

        case 'type_text': {
          const { target, text } = toolCall.args;
          const targetPage = getTargetPage(ctx, target.pageId);
          if (!targetPage) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const typePagePolicy = checkNonActivePagePolicy(
            ctx,
            targetPage,
            target.pageId,
          );
          if (!typePagePolicy.allowed) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'denied',
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  typePagePolicy.reasonCode ??
                  STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const typeOriginCheck = checkActivePageOriginPolicy(ctx, targetPage);
          if (!typeOriginCheck.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              target.pageId,
              typeOriginCheck.reasonCode,
            );
          }

          const resolved = await resolveTarget(
            targetPage,
            target,
            ctx.currentSnapshot!,
          );
          if (resolved.status === 'rejected') {
            return this.finalizeResult(
              markPreDispatchVersionConflict({
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: resolved.reasonCode,
                evidenceRefs: [],
              }),
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const policyCheck = ctx.policy.checkAction(
            toolCall,
            await inspectedTargetMetadata(resolved, targetPage),
            targetPage.url(),
          );

          if (!policyCheck.allowed) {
            await resolved.elementHandle.dispose().catch(() => undefined);
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'denied',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  policyCheck.reasonCode || STABLE_REASON_CODES.POLICY_DENIED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          // A read-only or disabled field never takes typed text; fill would
          // wait its whole timeout for it to become editable. Refuse at once.
          // An element fill cannot type into at all (isEditable throws) is
          // left to fill, as before.
          const editable = await Promise.resolve()
            .then(() => resolved.elementHandle.isEditable())
            .catch(() => null);
          if (editable === false) {
            await resolved.elementHandle.dispose().catch(() => undefined);
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.TARGET_DISABLED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const domSettle = await beginActionDomSettle(targetPage);
          let settled: DomSettleResult;
          try {
            if (ctx.signal?.aborted)
              throw new Error(STABLE_REASON_CODES.USER_CANCELLED);
            beginWriteDispatch(targetPage);
            await resolved.elementHandle.fill(text, { timeout: 15000 });
            settled = await settleWrite(domSettle);
          } finally {
            await resolved.elementHandle.dispose().catch(() => undefined);
            if (!writeDom) await domSettle.stop();
          }
          // Typing changes form state the page fingerprint cannot see; it
          // must break a run of identical clicks, not count as one.
          ctx.waiter.recordStateChange('type_text', target.nodeId);

          const postTypeOrigin = checkActivePageOriginPolicy(ctx, targetPage);
          if (!postTypeOrigin.allowed) {
            if (writeDom) {
              await writeDom.stop().catch(() => undefined);
              writeDom = undefined;
            }
            if (writeNetwork) ctx.onWritePhase?.('unconfirmed');
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              target.pageId,
              postTypeOrigin.reasonCode,
            );
          }

          const snapshot = await captureWriteSnapshot(
            targetPage,
            target.pageId,
            settled,
          );
          const postTypeCaptureOrigin = checkCapturedSnapshotOriginPolicy(
            ctx,
            targetPage,
            snapshot,
          );
          if (!postTypeCaptureOrigin.allowed) {
            if (writeNetwork) ctx.onWritePhase?.('unconfirmed');
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              target.pageId,
              postTypeCaptureOrigin.reasonCode,
              postTypeCaptureOrigin.rawUrl,
            );
          }

          return finalizeWriteResult(
            {
              requestId,
              actionId,
              status: 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: snapshot as unknown as JsonValue,
              reasonCode: null,
              evidenceRefs: [],
            },
            snapshot,
          );
        }

        case 'select_option': {
          const { target, value } = toolCall.args;
          const targetPage = getTargetPage(ctx, target.pageId);
          if (!targetPage) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const selectPagePolicy = checkNonActivePagePolicy(
            ctx,
            targetPage,
            target.pageId,
          );
          if (!selectPagePolicy.allowed) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'denied',
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  selectPagePolicy.reasonCode ??
                  STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const selectOriginCheck = checkActivePageOriginPolicy(
            ctx,
            targetPage,
          );
          if (!selectOriginCheck.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              target.pageId,
              selectOriginCheck.reasonCode,
            );
          }

          const resolved = await resolveTarget(
            targetPage,
            target,
            ctx.currentSnapshot!,
          );
          if (resolved.status === 'rejected') {
            return this.finalizeResult(
              markPreDispatchVersionConflict({
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: resolved.reasonCode,
                evidenceRefs: [],
              }),
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const selectPolicy = ctx.policy.checkAction(
            toolCall,
            await inspectedTargetMetadata(resolved, targetPage),
            targetPage.url(),
          );
          if (!selectPolicy.allowed) {
            await resolved.elementHandle.dispose().catch(() => undefined);
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'denied',
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  selectPolicy.reasonCode ?? STABLE_REASON_CODES.POLICY_DENIED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const domSettle = await beginActionDomSettle(targetPage);
          let observation: DomSettleResult | undefined;
          const settle = async () =>
            (observation ??= await settleWrite(domSettle));
          let captured: BrowserSnapshot | undefined;
          const selectPostOrigin: {
            denial: {
              reasonCode?: StableReasonCode | undefined;
              rawUrl?: string | undefined;
            } | null;
          } = { denial: null };
          const capture = async () => {
            if (captured) return captured;
            const settledState = await settle();
            const originCheck = checkActivePageOriginPolicy(ctx, targetPage);
            if (!originCheck.allowed) {
              selectPostOrigin.denial = {
                reasonCode: originCheck.reasonCode,
                rawUrl: safePageUrl(targetPage),
              };
              if (writeDom) {
                await writeDom.stop().catch(() => undefined);
                writeDom = undefined;
              }
              captured = await buildOriginSummarySnapshot(targetPage, {
                pageId: target.pageId,
                stateVersion: ctx.stateVersion,
                collectOpenPages: ctx.collectOpenPages,
              });
              return captured;
            }
            const nextSnapshot = await captureWriteSnapshot(
              targetPage,
              target.pageId,
              settledState,
            );
            const postCapture = checkCapturedSnapshotOriginPolicy(
              ctx,
              targetPage,
              nextSnapshot,
            );
            if (!postCapture.allowed) {
              selectPostOrigin.denial = {
                reasonCode: postCapture.reasonCode,
                rawUrl: postCapture.rawUrl,
              };
              captured = await buildOriginSummarySnapshot(targetPage, {
                pageId: target.pageId,
                stateVersion: ctx.stateVersion,
                collectOpenPages: ctx.collectOpenPages,
                ...(postCapture.rawUrl ? { rawUrl: postCapture.rawUrl } : {}),
              });
              return captured;
            }
            captured = nextSnapshot;
            return captured;
          };
          let dispatched = false;
          let outcome: Awaited<ReturnType<typeof selectCustomOption>> = {
            status: 'succeeded',
          };
          let snapshot: BrowserSnapshot;
          try {
            if (ctx.signal?.aborted)
              throw new Error(STABLE_REASON_CODES.USER_CANCELLED);
            const native = await resolved.elementHandle.evaluate((element) => {
              if (element.localName === 'select') return true;
              // The driver's follow-label variant never retargets an
              // interactive descendant or a contenteditable surface.
              if (
                (element as HTMLElement).isContentEditable ||
                element.matches('input, textarea, a, [role="link"]') ||
                element.closest(
                  'button, [role="button"], [role="checkbox"], [role="radio"]',
                )
              )
                return false;
              return element.closest('label')?.control?.localName === 'select';
            });
            if (native) {
              // Preserve the existing Playwright string (value or label) semantics.
              dispatched = true;
              beginWriteDispatch(targetPage);
              await resolved.elementHandle.selectOption(value, {
                timeout: 15000,
              });
            } else {
              const frame = resolved.frame;
              const initialUrls = [targetPage.url(), frame.url()];
              outcome = await selectCustomOption(
                resolved.elementHandle,
                value,
                {
                  signal: ctx.signal,
                  settleAfterClick: settle,
                  captureSelection: capture,
                  onWriteDispatch: () => {
                    dispatched = true;
                    beginWriteDispatch(targetPage);
                  },
                  authorizeClick: async (elementHandle, live) => {
                    const urls = [targetPage.url(), frame.url()];
                    if (
                      frame.isDetached() ||
                      !isSameOriginOwnedFrame(frame, targetPage.mainFrame()) ||
                      urls.some((url, index) => url !== initialUrls[index])
                    )
                      return STABLE_REASON_CODES.VERSION_CONFLICT;
                    const metadata = await inspectedTargetMetadata(
                      {
                        elementHandle,
                        node: { ...resolved.node, ...live },
                      },
                      /^about:(?:blank|srcdoc)$/.test(frame.url())
                        ? targetPage
                        : frame,
                    );
                    for (const url of new Set(urls)) {
                      if (!/^about:(?:blank|srcdoc)$/.test(url)) {
                        const scope = ctx.policy.checkNavigationUrl(url);
                        if (!scope.allowed)
                          return (
                            scope.reasonCode ??
                            STABLE_REASON_CODES.TARGET_NOT_ALLOWED
                          );
                      }
                      // Same policy as a regular click but with the actual DOM
                      // surface, not the snapshot metadata of the initial node.
                      const check = ctx.policy.checkAction(
                        { name: 'click', args: { target } },
                        metadata,
                        url,
                      );
                      if (!check.allowed)
                        return (
                          check.reasonCode ?? STABLE_REASON_CODES.POLICY_DENIED
                        );
                    }
                    return null;
                  },
                },
              ).catch((selectErr: unknown) => {
                const msg =
                  selectErr instanceof Error
                    ? selectErr.message
                    : String(selectErr);
                if (
                  !ctx.signal?.aborted &&
                  dispatched &&
                  (msg.includes('Timeout') || msg.includes('timed out'))
                ) {
                  return {
                    status: 'failed' as const,
                    reasonCode: STABLE_REASON_CODES.ACTION_TIMEOUT,
                    reason: '下拉选择操作超时。',
                  };
                }
                throw selectErr;
              });
            }
            // Only re-capture when the action succeeded or actually dispatched
            // browser input (which may have opened/closed a popup or drained
            // dialogs/downloads). Pre-dispatch rejections (e.g. el-cascader or
            // multi-select SELECT_TARGET_UNSUPPORTED) leave the DOM untouched
            // and reuse ctx.currentSnapshot without advancing stateVersion.
            snapshot =
              outcome.status === 'succeeded' || dispatched || captured
                ? await capture()
                : ctx.currentSnapshot!;
          } finally {
            await resolved.elementHandle.dispose().catch(() => undefined);
            if (!writeDom) await domSettle.stop();
          }
          const postSelectOrigin = selectPostOrigin.denial
            ? {
                allowed: false,
                reasonCode: selectPostOrigin.denial.reasonCode,
                rawUrl: selectPostOrigin.denial.rawUrl,
              }
            : checkCapturedSnapshotOriginPolicy(ctx, targetPage, snapshot);
          if (!postSelectOrigin.allowed) {
            if (writeDom) {
              await writeDom.stop().catch(() => undefined);
              writeDom = undefined;
            }
            if (writeNetwork) ctx.onWritePhase?.('unconfirmed');
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              target.pageId,
              postSelectOrigin.reasonCode,
              postSelectOrigin.rawUrl,
            );
          }
          if (outcome.status === 'succeeded' && !ctx.signal?.aborted)
            ctx.waiter.recordStateChange('select_option', target.nodeId);

          return finalizeWriteResult(
            {
              requestId,
              actionId,
              status: ctx.signal?.aborted ? 'cancelled' : outcome.status,
              data:
                outcome.status === 'succeeded'
                  ? (snapshot as unknown as JsonValue)
                  : ({
                      reason: outcome.reason,
                      snapshot,
                    } as unknown as JsonValue),
              reasonCode: ctx.signal?.aborted
                ? STABLE_REASON_CODES.USER_CANCELLED
                : outcome.status === 'succeeded'
                  ? null
                  : outcome.reasonCode,
              evidenceRefs: [],
            },
            snapshot,
          );
        }

        case 'press': {
          const { target, key } = toolCall.args;
          const targetPageId = target?.pageId || ctx.pageId;
          const targetPage = getTargetPage(ctx, target?.pageId);
          if (!targetPage) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const pressPagePolicy = checkNonActivePagePolicy(
            ctx,
            targetPage,
            targetPageId,
          );
          if (!pressPagePolicy.allowed) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'denied',
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  pressPagePolicy.reasonCode ??
                  STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const pressOriginCheck = checkActivePageOriginPolicy(ctx, targetPage);
          if (!pressOriginCheck.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              targetPageId,
              pressOriginCheck.reasonCode,
            );
          }

          // Watch the page before the key: a blur-triggered validation message
          // appears as a structure change right after Tab or Enter.
          const preSnapshot = ctx.currentSnapshot!;
          const isPlainEnterKey = /^(?:enter|numpadenter)$/i.test(key);
          const navGenBefore = isPlainEnterKey
            ? getTrackedMainDocumentGeneration(targetPage)
            : 0;
          let preInputNode: BrowserSnapshot['nodes'][number] | undefined;
          let targetIsSingleLineTextInput = false;
          let pressInputValue = '';
          let businessRequestCount = 0;
          const pendingBusinessRequests = new Set<Request>();
          let resolveAllBusinessSettled: (() => void) | null = null;
          let pollingSignatures: ReadonlySet<string> = new Set<string>();
          let pressListenersAttached = false;

          const onPressRequest = (request: Request) => {
            try {
              const rawUrl =
                typeof request.url === 'function' ? request.url() : '';
              if (!/^https?:\/\//i.test(rawUrl)) return;
              const method =
                typeof request.method === 'function'
                  ? request.method().toUpperCase()
                  : '';
              if (!method || method === 'OPTIONS' || method === 'HEAD') return;
              const resourceType =
                typeof request.resourceType === 'function'
                  ? request.resourceType().toLowerCase()
                  : '';
              const isNavigation =
                typeof request.isNavigationRequest === 'function'
                  ? Boolean(request.isNavigationRequest())
                  : false;
              if (
                !isNavigation &&
                resourceType !== 'xhr' &&
                resourceType !== 'fetch' &&
                resourceType !== 'document'
              ) {
                return;
              }
              const matchesInputValue = requestContainsInputValue(
                request,
                rawUrl,
                pressInputValue,
              );
              if (!matchesInputValue) {
                if (isLikelyNoiseOrHeartbeatUrl(rawUrl)) return;
                const rawSig = normalizePollingSignature(method, rawUrl);
                const redactedUrl =
                  typeof ctx.recorder?.redactAuthenticationText === 'function'
                    ? ctx.recorder.redactAuthenticationText(rawUrl)
                    : rawUrl;
                const sanitizedSig = normalizePollingSignature(
                  method,
                  sanitizeUrl(redactedUrl),
                );
                if (
                  (rawSig !== null && pollingSignatures.has(rawSig)) ||
                  (sanitizedSig !== null && pollingSignatures.has(sanitizedSig))
                ) {
                  return;
                }
              }
              businessRequestCount += 1;
              pendingBusinessRequests.add(request);
            } catch {
              // Non-blocking: ignore malformed request doubles.
            }
          };

          const onPressRequestDone = (request: Request) => {
            if (pendingBusinessRequests.delete(request)) {
              if (pendingBusinessRequests.size === 0) {
                resolveAllBusinessSettled?.();
              }
            }
          };

          const attachPressRequestListeners = () => {
            if (
              pressListenersAttached ||
              !isPlainEnterKey ||
              typeof targetPage.on !== 'function'
            ) {
              return;
            }
            const rawNetwork =
              typeof ctx.recorder?.getRawNetwork === 'function'
                ? ctx.recorder.getRawNetwork()
                : [];
            pollingSignatures = collectPollingSignatures(
              rawNetwork,
              ctx.getIdlePollingSignatures?.(),
            );
            pressListenersAttached = true;
            targetPage.on('request', onPressRequest);
            targetPage.on('requestfinished', onPressRequestDone);
            targetPage.on('requestfailed', onPressRequestDone);
          };

          const detachPressRequestListeners = () => {
            if (!pressListenersAttached) return;
            pressListenersAttached = false;
            const off =
              typeof targetPage.off === 'function'
                ? (event: string, fn: (req: Request) => void) =>
                    targetPage.off(event as 'request', fn)
                : typeof (targetPage as { removeListener?: unknown })
                      .removeListener === 'function'
                  ? (event: string, fn: (req: Request) => void) =>
                      (
                        targetPage as unknown as {
                          removeListener: (
                            event: string,
                            listener: (req: Request) => void,
                          ) => void;
                        }
                      ).removeListener(event, fn)
                  : null;
            if (!off) return;
            off('request', onPressRequest);
            off('requestfinished', onPressRequestDone);
            off('requestfailed', onPressRequestDone);
          };

          const waitForPendingBusinessRequests = async (): Promise<void> => {
            if (
              pendingBusinessRequests.size === 0 ||
              ctx.signal?.aborted ||
              isPageClosed(targetPage)
            ) {
              return;
            }
            const waitStart = Date.now();
            let timer: ReturnType<typeof setTimeout> | undefined;
            let onAbort: (() => void) | undefined;
            let onClose: (() => void) | undefined;
            try {
              await new Promise<void>((resolve) => {
                const done = () => {
                  resolveAllBusinessSettled = null;
                  resolve();
                };
                resolveAllBusinessSettled = done;
                onAbort = done;
                onClose = done;
                if (ctx.signal) {
                  ctx.signal.addEventListener('abort', onAbort, { once: true });
                }
                if (typeof targetPage.once === 'function') {
                  targetPage.once('close', onClose);
                }
                timer = setTimeout(done, PRESS_BUSINESS_REQUEST_WAIT_MS);
                if (pendingBusinessRequests.size === 0) done();
              });
            } finally {
              resolveAllBusinessSettled = null;
              if (timer !== undefined) clearTimeout(timer);
              if (ctx.signal && onAbort) {
                ctx.signal.removeEventListener('abort', onAbort);
              }
              if (onClose) {
                if (typeof targetPage.off === 'function') {
                  targetPage.off('close', onClose);
                } else if (
                  typeof (targetPage as { removeListener?: unknown })
                    .removeListener === 'function'
                ) {
                  (
                    targetPage as unknown as {
                      removeListener: (
                        event: string,
                        listener: () => void,
                      ) => void;
                    }
                  ).removeListener('close', onClose);
                }
              }
            }
            const elapsed = Date.now() - waitStart;
            const remaining = PRESS_BUSINESS_REQUEST_WAIT_MS - elapsed;
            if (
              pendingBusinessRequests.size === 0 &&
              remaining > 0 &&
              !ctx.signal?.aborted &&
              !isPageClosed(targetPage)
            ) {
              await waitForAbortableTimeout(
                Math.min(PRESS_BUSINESS_RENDER_QUIET_MS, remaining),
                ctx.signal,
              );
            }
          };

          const domSettle = await beginActionDomSettle(targetPage);
          let settled: DomSettleResult;
          let closedWithFallback: { pageId: string; page: Page } | null = null;
          try {
            if (target) {
              const resolved = await resolveTarget(
                targetPage,
                target,
                ctx.currentSnapshot!,
              );
              if (resolved.status === 'rejected') {
                return this.finalizeResult(
                  markPreDispatchVersionConflict({
                    requestId,
                    actionId,
                    status: 'failed',
                    // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                    data: ctx.currentSnapshot as unknown as JsonValue,
                    reasonCode: resolved.reasonCode,
                    evidenceRefs: [],
                  }),
                  toolCall,
                  ctx.currentSnapshot!,
                );
              }
              const pressPolicy = ctx.policy.checkAction(
                toolCall,
                await inspectedTargetMetadata(resolved, targetPage),
                targetPage.url(),
              );
              if (!pressPolicy.allowed) {
                await resolved.elementHandle.dispose().catch(() => undefined);
                return this.finalizeResult(
                  {
                    requestId,
                    actionId,
                    status: 'denied',
                    data: ctx.currentSnapshot as unknown as JsonValue,
                    reasonCode:
                      pressPolicy.reasonCode ??
                      STABLE_REASON_CODES.POLICY_DENIED,
                    evidenceRefs: [],
                  },
                  toolCall,
                  ctx.currentSnapshot!,
                );
              }
              // A plain Enter on a non-button control is authorized like a
              // click on the button it activates. The grant already checked
              // the snapshot's equivalent button; here the live DOM must
              // resolve to that same object and pass the click policy.
              // Only when the old policy would have refused the key: an
              // approved workflow inside its write scope never restricted
              // Enter, so it must not gain a stricter check here.
              if (
                /^(enter|numpadenter)$/i.test(key) &&
                !isButtonLikeNode(resolved.node) &&
                ctx.policy.restrictsActivation(targetPage.url())
              ) {
                const enter = await inspectedEnterButton(
                  ctx,
                  targetPage,
                  resolved,
                );
                if (enter.status === 'rejected') {
                  await resolved.elementHandle.dispose().catch(() => undefined);
                  return this.finalizeResult(
                    markPreDispatchVersionConflict({
                      requestId,
                      actionId,
                      status: 'denied',
                      data: ctx.currentSnapshot as unknown as JsonValue,
                      reasonCode: enter.reasonCode,
                      evidenceRefs: [],
                    }),
                    toolCall,
                    ctx.currentSnapshot!,
                  );
                }
                const buttonPolicy = ctx.policy.checkAction(
                  { name: 'click', args: { target } },
                  enter.metadata,
                  targetPage.url(),
                );
                if (!buttonPolicy.allowed) {
                  await resolved.elementHandle.dispose().catch(() => undefined);
                  return this.finalizeResult(
                    {
                      requestId,
                      actionId,
                      status: 'denied',
                      data: ctx.currentSnapshot as unknown as JsonValue,
                      reasonCode:
                        buttonPolicy.reasonCode ??
                        STABLE_REASON_CODES.POLICY_DENIED,
                      evidenceRefs: [],
                    },
                    toolCall,
                    ctx.currentSnapshot!,
                  );
                }
              }
              preInputNode = resolved.node;
              if (isPlainEnterKey && isSingleLineTextInputNode(resolved.node)) {
                const liveInput = await resolved.elementHandle
                  .evaluate((node) => {
                    const tag =
                      typeof (node as { tagName?: unknown }).tagName ===
                      'string'
                        ? node.tagName.toLowerCase()
                        : typeof (node as { localName?: unknown }).localName ===
                            'string'
                          ? (
                              node as { localName: string }
                            ).localName.toLowerCase()
                          : '';
                    if (tag === 'textarea') {
                      return { isTextarea: true, value: '' };
                    }
                    const rawValue = (node as { value?: unknown }).value;
                    const value = typeof rawValue === 'string' ? rawValue : '';
                    return { isTextarea: false, value };
                  })
                  .catch(() => ({ isTextarea: false, value: '' }));
                if (!liveInput.isTextarea) {
                  targetIsSingleLineTextInput = true;
                  pressInputValue = (
                    liveInput.value ||
                    resolved.node.value ||
                    ''
                  ).trim();
                  attachPressRequestListeners();
                }
              }
              try {
                await dispatchWithDialogAnswer(
                  ctx,
                  targetPage,
                  interactionDialogAnswer(
                    ctx.policy,
                    targetPage,
                    toolCall.args,
                    resolved.frame,
                  ),
                  () => {
                    beginWriteDispatch(targetPage);
                    return resolved.elementHandle.press(key, {
                      timeout: 15000,
                    });
                  },
                );
              } catch (pressErr) {
                if (
                  !ctx.signal?.aborted &&
                  isTargetClosedError(pressErr) &&
                  isPageClosed(targetPage)
                ) {
                  const active = ctx.reconcileActivePage?.();
                  if (
                    active &&
                    !isPageClosed(active.page) &&
                    active.page !== targetPage
                  ) {
                    closedWithFallback = active;
                  } else {
                    throw pressErr;
                  }
                } else {
                  throw pressErr;
                }
              } finally {
                await resolved.elementHandle.dispose().catch(() => undefined);
              }
            } else {
              if (isPlainEnterKey) {
                const preFocusedNode = preSnapshot.nodes.find(
                  (node) => node.focused === true,
                );
                if (
                  !preFocusedNode ||
                  isSingleLineTextInputNode(preFocusedNode)
                ) {
                  if (preFocusedNode) {
                    preInputNode = preFocusedNode;
                    targetIsSingleLineTextInput = true;
                    pressInputValue = (preFocusedNode.value ?? '').trim();
                  }
                  attachPressRequestListeners();
                }
              }
              try {
                await dispatchWithDialogAnswer(
                  ctx,
                  targetPage,
                  interactionDialogAnswer(
                    ctx.policy,
                    targetPage,
                    toolCall.args,
                  ),
                  () => {
                    beginWriteDispatch(targetPage);
                    return targetPage.keyboard.press(key);
                  },
                );
              } catch (pressErr) {
                if (
                  !ctx.signal?.aborted &&
                  isTargetClosedError(pressErr) &&
                  isPageClosed(targetPage)
                ) {
                  const active = ctx.reconcileActivePage?.();
                  if (
                    active &&
                    !isPageClosed(active.page) &&
                    active.page !== targetPage
                  ) {
                    closedWithFallback = active;
                  } else {
                    throw pressErr;
                  }
                } else {
                  throw pressErr;
                }
              }
            }
            if (!closedWithFallback && isPageClosed(targetPage)) {
              const active = ctx.reconcileActivePage?.();
              if (
                active &&
                !isPageClosed(active.page) &&
                active.page !== targetPage
              ) {
                closedWithFallback = active;
              }
            }
            if (closedWithFallback) {
              if (ctx.onWritePhase) writeUnconfirmed = true;
              settled = { stable: true, waitedMs: 0 };
            } else {
              try {
                settled = await settleWrite(domSettle);
              } catch (settleErr) {
                if (
                  !ctx.signal?.aborted &&
                  isTargetClosedError(settleErr) &&
                  isPageClosed(targetPage)
                ) {
                  const active = ctx.reconcileActivePage?.();
                  if (
                    active &&
                    !isPageClosed(active.page) &&
                    active.page !== targetPage
                  ) {
                    closedWithFallback = active;
                    if (ctx.onWritePhase) writeUnconfirmed = true;
                    settled = { stable: true, waitedMs: 0 };
                  } else {
                    throw settleErr;
                  }
                } else {
                  throw settleErr;
                }
              }
            }
            if (
              !closedWithFallback &&
              !writeNetwork &&
              !ctx.signal?.aborted &&
              pendingBusinessRequests.size > 0
            ) {
              await waitForPendingBusinessRequests();
            }
          } finally {
            detachPressRequestListeners();
            if (!writeDom) await domSettle.stop().catch(() => undefined);
          }
          // A key press can change form state (submit, tab, clear) without
          // changing the page fingerprint; it breaks a run of identical clicks.
          ctx.waiter.recordStateChange('press', target?.nodeId ?? `key:${key}`);

          if (!closedWithFallback && isPageClosed(targetPage)) {
            const active = ctx.reconcileActivePage?.();
            if (
              active &&
              !isPageClosed(active.page) &&
              active.page !== targetPage
            ) {
              closedWithFallback = active;
              if (ctx.onWritePhase) writeUnconfirmed = true;
            }
          }

          const pressSnapshotPage = closedWithFallback
            ? closedWithFallback.page
            : targetPage;
          const pressSnapshotPageId = closedWithFallback
            ? closedWithFallback.pageId
            : targetPageId;
          const postPressOrigin = checkActivePageOriginPolicy(
            ctx,
            pressSnapshotPage,
          );
          if (!postPressOrigin.allowed) {
            if (writeDom) {
              await writeDom.stop().catch(() => undefined);
              writeDom = undefined;
            }
            if (writeNetwork) ctx.onWritePhase?.('unconfirmed');
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              pressSnapshotPage,
              pressSnapshotPageId,
              postPressOrigin.reasonCode,
            );
          }

          let snapshot: BrowserSnapshot;
          if (closedWithFallback) {
            if (writeDom) {
              await writeDom.stop().catch(() => undefined);
              writeDom = undefined;
            }
            snapshot = await captureSettledSnapshot(
              ctx,
              closedWithFallback.page,
              closedWithFallback.pageId,
              { stable: true },
            );
          } else {
            snapshot = await captureWriteSnapshot(
              targetPage,
              targetPageId,
              settled,
            );
          }
          const postPressCaptureOrigin = checkCapturedSnapshotOriginPolicy(
            ctx,
            pressSnapshotPage,
            snapshot,
          );
          if (!postPressCaptureOrigin.allowed) {
            if (writeNetwork) ctx.onWritePhase?.('unconfirmed');
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              pressSnapshotPage,
              pressSnapshotPageId,
              postPressCaptureOrigin.reasonCode,
              postPressCaptureOrigin.rawUrl,
            );
          }

          let pressNoEffectHint: PressNoEffectHint | undefined;
          if (
            isPlainEnterKey &&
            !ctx.signal?.aborted &&
            !closedWithFallback &&
            businessRequestCount === 0
          ) {
            const postInputNode = target
              ? targetIsSingleLineTextInput
                ? (snapshot.nodes.find(
                    (node) =>
                      node.nodeId === target.nodeId &&
                      (node.frameId ?? 'main') === (target.frameId ?? 'main') &&
                      isSingleLineTextInputNode(node),
                  ) ??
                  snapshot.nodes.find(
                    (node) =>
                      node.focused === true && isSingleLineTextInputNode(node),
                  ))
                : undefined
              : (snapshot.nodes.find(
                  (node) =>
                    node.focused === true && isSingleLineTextInputNode(node),
                ) ??
                (preInputNode
                  ? snapshot.nodes.find(
                      (node) =>
                        node.nodeId === preInputNode!.nodeId &&
                        (node.frameId ?? 'main') ===
                          (preInputNode!.frameId ?? 'main') &&
                        isSingleLineTextInputNode(node),
                    )
                  : undefined));

            const isEligibleSingleLineInput = target
              ? targetIsSingleLineTextInput
              : Boolean(postInputNode);

            if (
              isEligibleSingleLineInput &&
              preSnapshot.displayUrl === snapshot.displayUrl &&
              typeof ctx.waiter.computeFingerprint === 'function' &&
              ctx.waiter.computeFingerprint(preSnapshot) ===
                ctx.waiter.computeFingerprint(snapshot) &&
              (settled.structuralMutations ?? 0) === 0 &&
              !settled.observationFailed &&
              getTrackedMainDocumentGeneration(targetPage) === navGenBefore &&
              (snapshot.dialogs?.length ?? 0) === 0 &&
              (snapshot.downloads?.length ?? 0) === 0 &&
              sameOpenPages(preSnapshot.openPages, snapshot.openPages)
            ) {
              const searchButton = findRelatedSearchButton(
                snapshot,
                postInputNode,
              );
              const inputNodeId =
                postInputNode?.nodeId ?? preInputNode?.nodeId ?? target?.nodeId;
              if (searchButton) {
                const searchButtonName = searchButton.name || '搜索';
                pressNoEffectHint = {
                  key,
                  ...(inputNodeId ? { inputNodeId } : {}),
                  searchButtonNodeId: searchButton.nodeId,
                  searchButtonName,
                  message: `Enter 没有触发请求或页面变化，可改点搜索按钮（nodeId=${searchButton.nodeId}，name=${searchButtonName}）。`,
                };
              } else {
                pressNoEffectHint = {
                  key,
                  ...(inputNodeId ? { inputNodeId } : {}),
                  message:
                    'Enter 没有触发请求或页面变化，可改点页面上的搜索/查询按钮。',
                };
              }
            }
          }

          const pressResult: ToolResult = {
            requestId,
            actionId,
            status: 'succeeded',
            // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
            data: snapshot as unknown as JsonValue,
            reasonCode: null,
            evidenceRefs: [],
          };
          if (pressNoEffectHint) {
            markPressNoEffectHint(pressResult, pressNoEffectHint);
          }
          return finalizeWriteResult(pressResult, snapshot);
        }

        case 'scroll': {
          const { pageId, direction, pixels } = toolCall.args;
          const targetPage = getTargetPage(ctx, pageId);
          if (!targetPage) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const scrollPagePolicy = checkNonActivePagePolicy(
            ctx,
            targetPage,
            pageId,
          );
          if (!scrollPagePolicy.allowed) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'denied',
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  scrollPagePolicy.reasonCode ??
                  STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const scrollOriginCheck = checkActivePageOriginPolicy(
            ctx,
            targetPage,
          );
          if (!scrollOriginCheck.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              pageId,
              scrollOriginCheck.reasonCode,
            );
          }

          const deltaY = direction === 'down' ? pixels : -pixels;
          await targetPage.mouse.wheel(0, deltaY);

          const postScrollOrigin = checkActivePageOriginPolicy(ctx, targetPage);
          if (!postScrollOrigin.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              pageId,
              postScrollOrigin.reasonCode,
            );
          }

          const snapshot = await captureBrowserSnapshot(targetPage, {
            pageId,
            stateVersion: ++ctx.stateVersion,
            recorder: ctx.recorder,
            ...(ctx.collectOpenPages
              ? { collectOpenPages: ctx.collectOpenPages }
              : {}),
            ...inheritedResponseStatusOptions(
              ctx.currentSnapshot,
              targetPage,
              pageId,
            ),
          });
          const postScrollCaptureOrigin = checkCapturedSnapshotOriginPolicy(
            ctx,
            targetPage,
            snapshot,
          );
          if (!postScrollCaptureOrigin.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              pageId,
              postScrollCaptureOrigin.reasonCode,
              postScrollCaptureOrigin.rawUrl,
            );
          }

          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: snapshot as unknown as JsonValue,
              reasonCode: null,
              evidenceRefs: [],
            },
            toolCall,
            snapshot,
          );
        }

        case 'wait_for': {
          const { pageId, condition, timeoutMs, target } = toolCall.args;
          const targetPage = getTargetPage(ctx, pageId);
          if (!targetPage) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const waitPagePolicy = checkNonActivePagePolicy(
            ctx,
            targetPage,
            pageId,
          );
          if (!waitPagePolicy.allowed) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'denied',
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  waitPagePolicy.reasonCode ??
                  STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const waitOriginCheck = checkActivePageOriginPolicy(ctx, targetPage);
          if (!waitOriginCheck.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              pageId,
              waitOriginCheck.reasonCode,
            );
          }

          try {
            if (condition === 'element_visible' && target) {
              const resolved = await resolveTarget(
                targetPage,
                target,
                ctx.currentSnapshot!,
                { allowHiddenForWait: true },
              );
              if (resolved.status === 'resolved') {
                try {
                  await resolved.elementHandle.waitForElementState('visible', {
                    timeout: timeoutMs || 15000,
                  });
                } finally {
                  await resolved.elementHandle.dispose().catch(() => undefined);
                }
              } else {
                return this.finalizeResult(
                  markPreDispatchVersionConflict({
                    requestId,
                    actionId,
                    status: 'failed',
                    // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                    data: ctx.currentSnapshot as unknown as JsonValue,
                    reasonCode: resolved.reasonCode,
                    evidenceRefs: [],
                  }),
                  toolCall,
                  ctx.currentSnapshot!,
                );
              }
            } else {
              await ctx.waiter.waitForState(
                targetPage,
                condition as
                  | 'dom_ready'
                  | 'navigation'
                  | 'element_visible'
                  | 'spinner_detach',
                { timeoutMs, signal: ctx.signal },
              );
            }
          } catch {
            const timeoutOriginCheck = checkActivePageOriginPolicy(
              ctx,
              targetPage,
            );
            if (!timeoutOriginCheck.allowed) {
              return this.denyDriftedPage(
                requestId,
                actionId,
                toolCall,
                ctx,
                targetPage,
                pageId,
                timeoutOriginCheck.reasonCode,
              );
            }
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.ACTION_TIMEOUT,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const postWaitOrigin = checkActivePageOriginPolicy(ctx, targetPage);
          if (!postWaitOrigin.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              pageId,
              postWaitOrigin.reasonCode,
            );
          }

          const snapshot = await captureBrowserSnapshot(targetPage, {
            pageId,
            stateVersion: ++ctx.stateVersion,
            recorder: ctx.recorder,
            ...(ctx.collectOpenPages
              ? { collectOpenPages: ctx.collectOpenPages }
              : {}),
            ...inheritedResponseStatusOptions(
              ctx.currentSnapshot,
              targetPage,
              pageId,
            ),
          });
          const postWaitCaptureOrigin = checkCapturedSnapshotOriginPolicy(
            ctx,
            targetPage,
            snapshot,
          );
          if (!postWaitCaptureOrigin.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              pageId,
              postWaitCaptureOrigin.reasonCode,
              postWaitCaptureOrigin.rawUrl,
            );
          }

          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: snapshot as unknown as JsonValue,
              reasonCode: null,
              evidenceRefs: [],
            },
            toolCall,
            snapshot,
          );
        }

        case 'capture': {
          if (isBrowserDisconnected(ctx)) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }
          const { pageId } = toolCall.args;
          const targetPage = getTargetPage(ctx, pageId);
          if (!targetPage) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: missingPageReasonCode(ctx, pageId),
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }
          if (isBrowserDisconnected(ctx, targetPage)) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.BROWSER_UNAVAILABLE,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const capturePagePolicy = checkNonActivePagePolicy(
            ctx,
            targetPage,
            pageId,
          );
          if (!capturePagePolicy.allowed) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'denied',
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  capturePagePolicy.reasonCode ??
                  STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const captureOriginCheck = checkActivePageOriginPolicy(
            ctx,
            targetPage,
          );
          if (!captureOriginCheck.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              pageId,
              captureOriginCheck.reasonCode,
            );
          }

          // A capture is read-only evidence. It must not replace the
          // observation the model is acting on: the model only receives the
          // screenshot artifact, so a new snapshot id would silently
          // invalidate every target it still holds (the action ledger already
          // excludes capture from its "latest snapshot" rule for the same
          // reason). Keep the current snapshot and its DOM witness/registry.
          let artifact: Artifact;
          try {
            artifact = await captureScreenshotSafely(ctx, targetPage);
          } catch (captureErr) {
            if (isTargetNotAllowedError(captureErr)) {
              return this.denyDriftedPage(
                requestId,
                actionId,
                toolCall,
                ctx,
                targetPage,
                pageId,
                STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
              );
            }
            throw captureErr;
          }

          const postCaptureOrigin = checkActivePageOriginPolicy(
            ctx,
            targetPage,
          );
          if (!postCaptureOrigin.allowed) {
            ctx.recorder.discardScreenshotArtifact(artifact);
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              pageId,
              postCaptureOrigin.reasonCode,
            );
          }

          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: artifact as unknown as JsonValue,
              reasonCode: null,
              evidenceRefs: [artifact.id],
            },
            toolCall,
            ctx.currentSnapshot!,
          );
        }

        case 'inspect_network': {
          const { pageId, urlContains, limit } = toolCall.args;
          const targetPage = getTargetPage(ctx, pageId);
          if (!targetPage) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'failed',
                // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode: STABLE_REASON_CODES.TARGET_NOT_FOUND,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const networkPagePolicy = checkNonActivePagePolicy(
            ctx,
            targetPage,
            pageId,
          );
          if (!networkPagePolicy.allowed) {
            return this.finalizeResult(
              {
                requestId,
                actionId,
                status: 'denied',
                data: ctx.currentSnapshot as unknown as JsonValue,
                reasonCode:
                  networkPagePolicy.reasonCode ??
                  STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
                evidenceRefs: [],
              },
              toolCall,
              ctx.currentSnapshot!,
            );
          }

          const networkOriginCheck = checkActivePageOriginPolicy(
            ctx,
            targetPage,
          );
          if (!networkOriginCheck.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              targetPage,
              pageId,
              networkOriginCheck.reasonCode,
            );
          }

          let entries = ctx.recorder.getRawNetwork();
          if (urlContains) {
            entries = entries.filter((e) => e.url.includes(urlContains));
          }
          const sliced = entries.slice(-limit);

          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: sliced as unknown as JsonValue,
              reasonCode: null,
              evidenceRefs: [],
            },
            toolCall,
            ctx.currentSnapshot!,
          );
        }

        case 'assert_criterion': {
          const { criterionId } = toolCall.args;
          const criterionOriginCheck = checkActivePageOriginPolicy(
            ctx,
            ctx.page,
          );
          if (!criterionOriginCheck.allowed) {
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              ctx.page,
              ctx.pageId,
              criterionOriginCheck.reasonCode,
            );
          }
          let evidenceArtifact: Artifact;
          try {
            evidenceArtifact = await captureScreenshotSafely(ctx, ctx.page);
          } catch (captureErr) {
            if (isTargetNotAllowedError(captureErr)) {
              return this.denyDriftedPage(
                requestId,
                actionId,
                toolCall,
                ctx,
                ctx.page,
                ctx.pageId,
                STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
              );
            }
            throw captureErr;
          }
          const postCriterionOrigin = checkActivePageOriginPolicy(
            ctx,
            ctx.page,
          );
          if (!postCriterionOrigin.allowed) {
            ctx.recorder.discardScreenshotArtifact(evidenceArtifact);
            return this.denyDriftedPage(
              requestId,
              actionId,
              toolCall,
              ctx,
              ctx.page,
              ctx.pageId,
              postCriterionOrigin.reasonCode,
            );
          }
          const evidenceRefs = [evidenceArtifact.id];

          const status = ctx.currentSnapshot?.responseStatus;
          const isErrorPage =
            status !== null && status !== undefined && status >= 400;

          const criterionResult: CriterionResult = {
            criterionId,
            result: isErrorPage ? 'failed' : 'passed',
            reason: isErrorPage
              ? `Criterion '${criterionId}' failed: page response status was ${status}.`
              : `Criterion '${criterionId}' satisfied based on active page state (${ctx.page.url()}).`,
            evidenceRefs,
          };

          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: criterionResult as unknown as JsonValue,
              reasonCode: null,
              evidenceRefs,
            },
            toolCall,
            ctx.currentSnapshot!,
          );
        }

        case 'finish_case': {
          const { summary, gaps } = toolCall.args;
          const verdict: Verdict = {
            id: randomUUID(),
            caseId: randomUUID(),
            attemptId: randomUUID(),
            status: 'passed',
            reasonCode: 'COMPLETED',
            summary,
            criterionResults: [],
            gaps: gaps || [],
            createdAt: new Date().toISOString(),
          };

          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: verdict as unknown as JsonValue,
              reasonCode: null,
              evidenceRefs: [],
            },
            toolCall,
            ctx.currentSnapshot!,
          );
        }

        case 'request_input': {
          const { kind, prompt } = toolCall.args;
          const inputRequest: InputRequest = {
            id: randomUUID(),
            runId: ctx.recorder.getRunId(),
            kind,
            status: 'pending',
            prompt,
            expiresAt: new Date(Date.now() + 600000).toISOString(),
            version: 1,
          };

          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: inputRequest as unknown as JsonValue,
              reasonCode: null,
              evidenceRefs: [],
            },
            toolCall,
            ctx.currentSnapshot!,
          );
        }

        case 'submit_case': {
          const { candidate } = toolCall.args;
          const caseDef: CaseDefinition = {
            id: randomUUID(),
            runId: ctx.recorder.getRunId(),
            projectId: ctx.recorder.getProjectId(),
            version: 1,
            title: candidate.title,
            summary: candidate.summary,
            preconditions: candidate.preconditions || [],
            outline: candidate.outline || [],
            criteria: candidate.criteria || [],
          };

          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: caseDef as unknown as JsonValue,
              reasonCode: null,
              evidenceRefs: [],
            },
            toolCall,
            ctx.currentSnapshot!,
          );
        }

        case 'report_suspect': {
          const { caseId, criterionId, actual, evidenceRefs, reproSteps } =
            toolCall.args;
          const finding: Finding = {
            id: randomUUID(),
            runId: ctx.recorder.getRunId(),
            caseIds: [caseId],
            kind: 'functional',
            status: 'suspected',
            title: `Suspected failure on criterion ${criterionId}`.slice(
              0,
              200,
            ),
            severity: 'medium',
            expected: `Criterion ${criterionId} satisfied`.slice(0, 4000),
            actual: actual.slice(0, 4000),
            expectedSource: 'generic_smoke',
            reproSteps: reproSteps || [],
            evidenceRefs: evidenceRefs || [],
            reproductionRef: null,
            triageDisposition: 'open',
            version: 1,
          };

          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: finding as unknown as JsonValue,
              reasonCode: null,
              evidenceRefs: evidenceRefs || [],
            },
            toolCall,
            ctx.currentSnapshot!,
          );
        }

        case 'complete_reproduction': {
          const { outcome, summary, evidenceRefs } = toolCall.args;
          const reproduction: Reproduction = {
            id: randomUUID(),
            findingId: randomUUID(),
            taskId: ctx.recorder.getTaskId() || randomUUID(),
            outcome,
            freshContext: true,
            summary: summary.slice(0, 4000),
            evidenceRefs: evidenceRefs || [],
            createdAt: new Date().toISOString(),
          };

          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: 'succeeded',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: reproduction as unknown as JsonValue,
              reasonCode: null,
              evidenceRefs: evidenceRefs || [],
            },
            toolCall,
            ctx.currentSnapshot!,
          );
        }

        default: {
          return this.finalizeResult(
            {
              requestId,
              actionId,
              status: 'failed',
              // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
              data: ctx.currentSnapshot as unknown as JsonValue,
              reasonCode: STABLE_REASON_CODES.VALIDATION_ERROR,
              evidenceRefs: [],
            },
            toolCall,
            ctx.currentSnapshot!,
          );
        }
      }
    } catch (err) {
      const errStr = (err as Error).message || String(err);
      let reasonCode: string = STABLE_REASON_CODES.BROWSER_UNAVAILABLE;

      if (ctx.signal?.aborted) {
        // If the browser command was already in flight, its side effects
        // are unknown. Do not claim the action never happened.
        reasonCode = STABLE_REASON_CODES.USER_CANCELLED;
      } else if (errStr.includes(STABLE_REASON_CODES.REPEATED_ACTION_LIMIT)) {
        reasonCode = STABLE_REASON_CODES.REPEATED_ACTION_LIMIT;
      } else if (errStr.includes(STABLE_REASON_CODES.USER_CANCELLED)) {
        reasonCode = STABLE_REASON_CODES.USER_CANCELLED;
      } else if (isBrowserDisconnected(ctx) || !hasAnyLivePage(ctx)) {
        reasonCode = STABLE_REASON_CODES.BROWSER_UNAVAILABLE;
      } else if (isTargetClosedError(err)) {
        const requestedPageId =
          toolCall.name === 'observe' || toolCall.name === 'capture'
            ? (toolCall.args as { pageId?: string } | undefined)?.pageId
            : undefined;
        reasonCode =
          requestedPageId && requestedPageId !== ctx.pageId
            ? STABLE_REASON_CODES.TARGET_NOT_FOUND
            : STABLE_REASON_CODES.BROWSER_UNAVAILABLE;
      } else if (errStr.includes(STABLE_REASON_CODES.CAPTURE_FAILED)) {
        reasonCode = STABLE_REASON_CODES.CAPTURE_FAILED;
      } else if (errStr.includes('Timeout') || errStr.includes('timed out')) {
        reasonCode = STABLE_REASON_CODES.ACTION_TIMEOUT;
      }

      const active = ctx.reconcileActivePage?.();
      const fallbackPage = active?.page ?? ctx.page;
      const fallbackPageId = active?.pageId ?? ctx.pageId;
      if (!ctx.signal?.aborted && isTargetNotAllowedError(err)) {
        return this.denyDriftedPage(
          requestId,
          actionId,
          toolCall,
          ctx,
          fallbackPage,
          fallbackPageId,
          STABLE_REASON_CODES.TARGET_NOT_ALLOWED,
        );
      }
      const snapshot =
        ctx.currentSnapshot ||
        (await captureBaselineOrSummarySnapshot(
          ctx,
          fallbackPage,
          fallbackPageId,
        ));

      return this.finalizeResult(
        {
          requestId,
          actionId,
          status:
            reasonCode === STABLE_REASON_CODES.USER_CANCELLED
              ? 'cancelled'
              : 'failed',
          // SAFETY: the snapshot/result object is JSON-serializable; the ToolResult contract types data as JsonValue.
          data: snapshot as unknown as JsonValue,
          reasonCode,
          evidenceRefs: [],
        },
        toolCall,
        snapshot,
      );
    } finally {
      if (writeDom) await writeDom.stop().catch(() => undefined);
      writeNetwork?.stop();
      writeReplies?.stop();
    }
  }
}
