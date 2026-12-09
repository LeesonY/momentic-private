import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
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
import type { BrowserSessionOptions, SessionRecording } from './types.js';
import { getRrwebScript } from './rrweb-script.js';
import { PolicyInterceptor } from './policy.js';
import { SessionRecorder, isValidUuid } from './recorder.js';
import { ReplayAssetCollector } from './replay-assets.js';
import { WaitAndRecoveryManager } from './waiter.js';
import { watchWriteEvidence } from './write-evidence.js';
import { ToolExecutor } from './executor.js';
import {
  captureBrowserSnapshot,
  resolveFallbackMainDocumentStatus,
  scrubSnapshotNodeCaptions,
  trackContextMainDocumentResponses,
  trackPageMainDocumentResponses,
} from './snapshot.js';
import { PageTabManager } from './page-tabs.js';
import { sanitizeText, sanitizeUrl } from './redaction.js';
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

function createSessionRecorder(
  options: BrowserSessionOptions,
): SessionRecorder {
  return new SessionRecorder({
    projectId: options.projectId,
    runId: options.runId,
    taskId: options.taskId,
    artifactsDir: options.artifactsDir,
  });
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
  private rrwebEvents: unknown[] = [];
  private rrwebRawBytes = 0;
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
  private readonly abortController = new AbortController();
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
        this.socketFramesSent++;
      });
    });
  }

  constructor(
    id: string,
    options: BrowserSessionOptions,
    context: BrowserContext,
    page: Page,
    pageId: string,
    recorder = createSessionRecorder(options),
  ) {
    this.id = id;
    this.taskId = options.taskId;
    this.context = context;
    this.recorder = recorder;
    this.recorder.attachDialogListener(context);

    this.policy = new PolicyInterceptor({
      mode: options.mode,
      allowedOrigins: options.allowedOrigins,
      restrictedPaths: options.restrictedPaths,
      writeScope: options.writeScope,
    });

    this.recordingEnabled = options.enableRecording === true;
    this.maxRecordingBytes = options.maxRecordingBytes ?? 20 * 1024 * 1024;
    this.recordingViewport = options.viewport ?? { width: 1280, height: 720 };

    trackContextMainDocumentResponses(context);
    this.recorder.attachToPage(page);
    trackPageMainDocumentResponses(page);
    this.trackSocketFrames(page);

    if (this.recordingEnabled) {
      this.replayAssets = new ReplayAssetCollector({
        isSensitiveUrl: (url) =>
          this.recorder.redactAuthenticationText(url) !== url,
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
      onPageRegistered: (newPage) => {
        this.recorder.attachToPage(newPage);
        trackPageMainDocumentResponses(newPage);
        this.trackSocketFrames(newPage);
      },
      onPageClosed: (closedPageId) => {
        if (this.currentSnapshot?.pageId === closedPageId) {
          this.currentSnapshot = null;
        }
      },
    });
  }

  /** Context binding target: bounded batches of rrweb events from any page. */
  public addRrwebEvents(batch: unknown): void {
    if (!this.recordingEnabled || this.recordingStopped) return;
    if (!Array.isArray(batch)) return;
    try {
      for (const item of batch) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const event = item as { timestamp?: unknown };
        if (
          typeof event.timestamp !== 'number' ||
          !Number.isFinite(event.timestamp)
        )
          continue;
        // Cross-document streams can restart their clock; keep one monotonic
        // timeline so replay and anchors cannot move backwards.
        const timestamp = Math.max(
          event.timestamp,
          this.recordingEndedAt ?? event.timestamp,
        );
        (event as { timestamp: number }).timestamp = timestamp;
        this.recordingStartedAt ??= timestamp;
        this.recordingEndedAt = timestamp;
        this.rrwebEvents.push(event);
        this.rrwebRawBytes += JSON.stringify(event).length;
        if (this.rrwebRawBytes > this.maxRecordingBytes) {
          this.recordingStatus = 'degraded';
          this.recordingError = `rrweb recording exceeded ${this.maxRecordingBytes} bytes; recording stopped and the recorded part was kept.`;
          this.stopRrwebRecording();
          break;
        }
      }
    } catch (error) {
      this.recordingStatus = 'degraded';
      this.recordingError = `rrweb recording failed: ${(error as Error).message || 'unknown error'}`;
      this.stopRrwebRecording();
    }
  }

  public markRecordingDegraded(message: string): void {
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
  }

  public getRecording(): SessionRecording | null {
    if (!this.recordingEnabled) return null;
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
  }

  public getPageById(id: string): Page | undefined {
    return this.tabs.getPageById(id);
  }

  public getPageId(page: Page): string | undefined {
    return this.tabs.getPageId(page);
  }

  public async executeTool(
    toolCall: ToolCall,
    options?: BrowserExecuteToolOptions,
  ): Promise<ToolResult> {
    options?.onWritePhase?.('pre_dispatch');
    return this.withSessionLock(async () => {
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
        this.recorder.recordActionAudit({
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
      const onWriteEvidence = options?.onWritePhase
        ? options.onWriteEvidence
        : undefined;
      // Subscribed before the first driver command. A watch that cannot start
      // gives no evidence, so the caller keeps its conservative settlement.
      const evidenceWatch =
        onWriteEvidence && !combinedController.signal.aborted
          ? await watchWriteEvidence(
              this.evidencePage(toolCall),
              () => this.socketFramesSent,
            ).catch(() => undefined)
          : undefined;
      try {
        const onWritePhase = options?.onWritePhase;
        const { result, snapshot } = await this.executor.execute(toolCall, {
          page: this.page,
          pageId: this.activePageId,
          getPage: (id: string) => this.tabs.getPageById(id),
          stateVersion: this.stateVersion,
          currentSnapshot: this.currentSnapshot,
          policy: this.policy,
          recorder: this.recorder,
          waiter: this.waiter,
          signal: combinedController.signal,
          collectOpenPages: (opts) =>
            this.tabs.collectOpenPages({
              ...opts,
              signal: combinedController.signal,
            }),
          switchPage: (pageId, opts) => this.tabs.switchPage(pageId, opts),
          reconcileActivePage: () => this.tabs.reconcileActivePage(),
          restoreActivePage: (pageId) => this.tabs.restoreActivePage(pageId),
          onWritePhase: onWritePhase
            ? (phase) => {
                if (phase === 'unconfirmed') writeUnconfirmed = true;
                onWritePhase(phase);
              }
            : undefined,
        });
        this.currentSnapshot = snapshot;
        const evidence = await evidenceWatch?.finish();
        if (
          evidence &&
          result.status === 'succeeded' &&
          !combinedController.signal.aborted
        ) {
          // No write channel was used: the audit journal records the action's
          // own outcome rather than an unconfirmed write.
          if (!evidence.mutationObserved) writeUnconfirmed = false;
          onWriteEvidence?.(evidence);
        }
        // The task continues in its login browser. Known auth values remain
        // private even if the application echoes them on a later page.
        if (result.data === (snapshot as unknown as ToolResult['data'])) {
          result.data = this.redactAuthenticationSnapshot(
            snapshot,
          ) as unknown as ToolResult['data'];
        } else if (
          toolCall.name === 'select_option' &&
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
        this.stateVersion = snapshot.stateVersion;
        if (mutating)
          this.recorder.recordActionAudit({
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
      this.tabs.reconcileActivePage();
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
        this.currentSnapshot = await captureBrowserSnapshot(this.page, {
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
      }
      return this.redactAuthenticationSnapshot(this.currentSnapshot);
    });
  }

  /** Trusted Worker lifecycle only; not a model/browser tool. */
  public beginPrivateAuthentication(): void {
    this.recorder.beginPrivateAuthentication();
  }

  public endPrivateAuthentication(): void {
    this.recorder.endPrivateAuthentication();
  }

  public rememberAuthenticationValue(value: string): void {
    this.recorder.rememberAuthenticationValue(value);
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
    if (this.isClosed) {
      throw new Error(`BrowserSession '${this.id}' is closed.`);
    }
    this.tabs.reconcileActivePage();
    return this.recorder.captureScreenshot(this.page, options);
  }

  public async cancel(reason = 'Action cancelled by caller'): Promise<void> {
    this.abortController.abort(reason);
  }

  public async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    // Revoke any in-flight dialog grant without removing the context's
    // default responder while recording and trace are still flushing.
    this.abortController.abort('Browser session is closing');
    await this.flushRecording();
    this.stopRrwebRecording();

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
      this.recorder.clearAuthenticationValues();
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
    try {
      await this.page
        .locator('body')
        .filter({ hasText: /\S/ })
        .waitFor({ state: 'visible', timeout: timeoutMs });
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
      options.launchBrowser ??
      (() =>
        chromium.launch({
          headless: true,
          chromiumSandbox: true,
          args: [], // DO NOT pass --no-sandbox
        }));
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

    let session: BrowserSessionImpl;
    try {
      // Subscribe before any page or auth-state restoration can trigger a dialog.
      const recorder = createSessionRecorder(options);
      recorder.attachDialogListener(context);

      // 2. Auth state: ONLY imported if explicitly approved
      if (options.approvedAuthState) {
        recorder.beginPrivateAuthentication();
        if (options.approvedAuthState.cookies?.length) {
          await context.addCookies(options.approvedAuthState.cookies);
        }
        if (options.approvedAuthState.origins?.length) {
          for (const originEntry of options.approvedAuthState.origins) {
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
      }

      // 3. Optional Trace start
      if (options.enableTrace) {
        await context.tracing
          .start({ screenshots: true, snapshots: true })
          .catch(() => {});
      }

      const page = await context.newPage();
      session = new BrowserSessionImpl(
        sessionId,
        options,
        context,
        page,
        randomUUID(),
        recorder,
      );
    } catch (error) {
      // No session owns the new context if initialization fails.
      await context.close().catch(() => {});
      throw error;
    }
    this.sessions.set(sessionId, session);

    if (options.enableRecording) {
      try {
        await context.exposeBinding(
          '__localqa_rrweb_emit',
          (source, batch: unknown) => {
            try {
              if (!session.isPageAllowedForRecording(source.page)) return;
              session.addRrwebEvents(batch);
            } catch (error) {
              session.markRecordingDegraded(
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
        session.markRecordingDegraded(
          `rrweb recording setup failed: ${(error as Error).message || 'unknown error'}`,
        );
      }
    }

    return session;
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
