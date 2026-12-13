import type {
  Page,
  BrowserContext,
  Dialog,
  Request,
  Response,
  Download,
} from 'playwright';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  Artifact,
  ConsoleEntry,
  DownloadNote,
  NetworkEntry,
} from '@localqa/contracts';
import { validateContract } from '@localqa/contracts';
import {
  compileAuthTextRedactor,
  EMPTY_AUTH_TEXT_REDACTOR,
  type AuthTextRedactor,
} from './auth-redactor.js';
import { sanitizeUrl, sanitizeText } from './redaction.js';
import { summarizeDownloadedFile } from './download-summary-worker.js';
import { scrubCaptionAssignments } from './snapshot.js';
import type { RecorderOptions } from './types.js';

export type ActionNetworkEntry = NetworkEntry & {
  idlePolling?: boolean;
  requestId?: string;
};

export interface ActionAuditEntry {
  attemptId: string;
  tool: string;
  phase: 'intent' | 'settlement';
  outcome?:
    'succeeded' | 'failed' | 'denied' | 'cancelled' | 'blocked' | 'unknown';
  reasonCode?: string | null;
  actionId?: string | null;
}

async function hashFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function isValidUuid(id: unknown): id is string {
  return typeof id === 'string' && UUID_REGEX.test(id);
}

/** Permission for a single browser command, never for the observation after it. */
export type DialogAnswer =
  | { kind: 'navigate' | 'dismiss' }
  | { kind: 'accept'; canAccept: () => boolean; promptText?: string };

interface DialogWindow {
  answer: DialogAnswer;
  allowedAtDispatch: boolean;
  used: boolean;
}

interface WriteDialogReplies {
  pending: number;
  failed: boolean;
}

function canAcceptDialog(answer: DialogAnswer): boolean {
  try {
    return answer.kind === 'accept' && answer.canAccept();
  } catch {
    // If the current page/frame cannot be checked, do not accept the dialog.
    return false;
  }
}

/** A native dialog the page opened, and what was done with it. */
export interface DialogRecord {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  outcome: 'accepted' | 'dismissed';
  reason: string;
}

export const DIALOG_REPLY_UNCONFIRMED_REASON = '答复失败（页面可能已关闭）';

interface TrackedDownload {
  note: DownloadNote;
  queued: boolean;
}

const MAX_DIALOG_RECORDS = 10;
const MAX_DOWNLOAD_RECORDS = 10;
// Only paid while a download is still in flight; it covers reading the
// finished file so its summary reaches the same observation.
const DOWNLOAD_SETTLE_WAIT_MS = 1_500;
const DIMENSION_PROBE_TIMEOUT_MS = 1_000;
const MAX_FULL_PAGE_SCREENSHOT_HEIGHT_PX = 8_000;
const MAX_FULL_PAGE_SCREENSHOT_PIXELS = 16_000_000;
const FULL_PAGE_SCREENSHOT_BUDGET_RATIO = 0.45;
const CDP_SCREENSHOT_MIN_REMAINING_MS = 200;
const CDP_SCREENSHOT_RESERVE_RATIO = 0.35;
const CDP_SCREENSHOT_RESERVE_MAX_MS = 2_000;
const CDP_SCREENSHOT_DEFAULT_TIMEOUT_MS = 5_000;

async function withLocalTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  errorMessage: string,
): Promise<T> {
  void operation.catch(() => {});
  const boundedMs = Math.max(1, Math.floor(timeoutMs));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(errorMessage)), boundedMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function getCdpSessionContext(
  page: Page,
): Pick<BrowserContext, 'newCDPSession'> | null {
  try {
    const context = typeof page.context === 'function' ? page.context() : null;
    if (context && typeof context.newCDPSession === 'function') {
      return context;
    }
  } catch {
    return null;
  }
  return null;
}

function isPageOrBrowserGone(page: Page): boolean {
  try {
    if (typeof page.isClosed === 'function' && page.isClosed()) return true;
  } catch {
    return true;
  }
  try {
    const browser =
      typeof page.context === 'function' ? page.context()?.browser?.() : null;
    if (
      browser &&
      typeof browser.isConnected === 'function' &&
      !browser.isConnected()
    ) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

export interface SessionRecorderOptions extends RecorderOptions {
  isPageAllowed?: ((page: Page) => boolean) | undefined;
  isUrlAllowed?: ((url: string) => boolean) | undefined;
}

export class SessionRecorder {
  private readonly isPageAllowed: ((page: Page) => boolean) | undefined;
  private readonly isUrlAllowed: ((url: string) => boolean) | undefined;
  private blockedRequests = new WeakSet<Request>();
  private dialogAnswers = new WeakMap<Page, DialogWindow>();
  private dialogRecords = new WeakMap<Page, DialogRecord[]>();
  private writeDialogReplies = new WeakMap<Page, WriteDialogReplies>();
  private downloadQueues = new WeakMap<Page, TrackedDownload[]>();
  private pendingDownloads = new WeakMap<Page, Set<Promise<void>>>();
  private closedDialogs = new WeakSet<Dialog>();
  private readonly onDialogClosed = (dialog: Dialog): void => {
    this.closedDialogs.add(dialog);
  };
  private dialogContext: BrowserContext | null = null;
  private dialogListener: ((dialog: Dialog) => void) | null = null;
  private dialogContextCloseListener: (() => void) | null = null;
  private readonly maxConsoleSummary: number;
  private readonly maxNetworkSummary: number;
  private readonly maxConsoleBuffer: number;
  private readonly maxNetworkBuffer: number;
  private readonly artifactsDir: string | null;
  private readonly actionAuditPath: string | null;

  private consoleLogs: string[] = [];
  private networkEntries: NetworkEntry[] = [];
  private readonly networkEntryPages = new WeakMap<NetworkEntry, Page>();
  private readonly networkEntryRequests = new WeakMap<NetworkEntry, Request>();
  private readonly idlePollingRequests = new WeakSet<Request>();
  private readonly networkRequestIds = new WeakMap<Request, string>();
  private nextNetworkRequestId = 0;
  /** Timestamped, bounded evidence for TaskRecording (separate from the
   * human/model-facing summaries, which may keep more query detail). */
  private consoleEntries: ConsoleEntry[] = [];
  private recordingNetworkEntries: NetworkEntry[] = [];
  private readonly maxRecordingEntries = 2000;
  private consoleRecordingTruncated = false;
  private networkRecordingTruncated = false;
  private requestStartedAt = new WeakMap<Request, number>();
  /** One recording entry per request, updated in place when it completes. */
  private recordingNetworkByRequest = new WeakMap<Request, NetworkEntry>();
  private privateAuthentication = false;
  private readonly sensitiveValues: string[] = [];
  private authRedactor: AuthTextRedactor = EMPTY_AUTH_TEXT_REDACTOR;
  private recordingFrozen = false;
  private taskDataCleared = false;

  public getAuthTextRedactor(): AuthTextRedactor {
    return this.authRedactor;
  }

  /** Login diagnostics must never survive into a task's later observations. */
  public beginPrivateAuthentication(): void {
    this.privateAuthentication = true;
    this.consoleLogs = [];
    this.networkEntries = [];
    this.consoleEntries = [];
    this.recordingNetworkEntries = [];
  }

  public endPrivateAuthentication(): void {
    this.consoleLogs = [];
    this.networkEntries = [];
    this.consoleEntries = [];
    this.recordingNetworkEntries = [];
    this.privateAuthentication = false;
  }

  public freezeRecording(): void {
    this.recordingFrozen = true;
  }

  private get suppressPrivateTelemetry(): boolean {
    return this.privateAuthentication || this.recordingFrozen;
  }

  /** Trusted auth material only, retained privately for this browser's lifetime. */
  public rememberAuthenticationValue(value: string): void {
    if (value && !this.sensitiveValues.includes(value)) {
      this.sensitiveValues.push(value);
      this.authRedactor = compileAuthTextRedactor(this.sensitiveValues);
      this.redactExistingDiagnostics(compileAuthTextRedactor([value]));
    }
  }

  private redactExistingDiagnostics(redactor: AuthTextRedactor): void {
    if (redactor.isEmpty) return;
    for (let i = 0; i < this.consoleLogs.length; i += 1) {
      const line = this.consoleLogs[i]!;
      const safe = redactor.redact(line);
      if (safe !== line) this.consoleLogs[i] = safe;
    }
    for (let i = 0; i < this.consoleEntries.length; i += 1) {
      const entry = this.consoleEntries[i]!;
      const safe = redactor.redact(entry.text);
      if (safe !== entry.text) entry.text = safe;
    }
    for (let i = 0; i < this.networkEntries.length; i += 1) {
      const entry = this.networkEntries[i]!;
      const safeUrl = redactor.redact(entry.url);
      if (safeUrl !== entry.url) entry.url = safeUrl;
      if (entry.summary !== undefined) {
        const safeSummary = redactor.redact(entry.summary);
        if (safeSummary !== entry.summary) entry.summary = safeSummary;
      }
    }
    for (let i = 0; i < this.recordingNetworkEntries.length; i += 1) {
      const entry = this.recordingNetworkEntries[i]!;
      const safeUrl = redactor.redact(entry.url);
      if (safeUrl !== entry.url) entry.url = safeUrl;
      if (entry.summary !== undefined) {
        const safeSummary = redactor.redact(entry.summary);
        if (safeSummary !== entry.summary) entry.summary = safeSummary;
      }
    }
  }

  /** Replace the current private material set (used for rotating storage tokens). */
  public replaceAuthenticationValues(values: readonly string[]): void {
    const previousSet = new Set(this.sensitiveValues);
    const nextSet = new Set<string>();
    const added: string[] = [];
    for (let i = 0; i < values.length; i += 1) {
      const value = values[i];
      if (!value || nextSet.has(value)) continue;
      nextSet.add(value);
      if (!previousSet.has(value)) added.push(value);
    }
    if (added.length === 0 && nextSet.size === previousSet.size) return;

    this.sensitiveValues.splice(0, this.sensitiveValues.length, ...nextSet);
    this.authRedactor = compileAuthTextRedactor(this.sensitiveValues);
    if (added.length > 0) {
      this.redactExistingDiagnostics(compileAuthTextRedactor(added));
    }
  }

  public clearAuthenticationValues(): void {
    this.sensitiveValues.length = 0;
    this.authRedactor = EMPTY_AUTH_TEXT_REDACTOR;
  }

  public clearTaskData(): void {
    this.taskDataCleared = true;
    this.detachDialogListener();
    this.dialogAnswers = new WeakMap();
    this.dialogRecords = new WeakMap();
    this.writeDialogReplies = new WeakMap();
    this.downloadQueues = new WeakMap();
    this.pendingDownloads = new WeakMap();
    this.closedDialogs = new WeakSet();
    this.blockedRequests = new WeakSet();
    this.requestStartedAt = new WeakMap();
    this.recordingNetworkByRequest = new WeakMap();
    this.consoleLogs = [];
    this.networkEntries = [];
    this.consoleEntries = [];
    this.recordingNetworkEntries = [];
    this.sensitiveValues.length = 0;
    this.authRedactor = EMPTY_AUTH_TEXT_REDACTOR;
    this.privateAuthentication = false;
    this.recordingFrozen = true;
    this.consoleRecordingTruncated = false;
    this.networkRecordingTruncated = false;
    this.isTracing = false;
    this.traceDiscardPromise = null;
    this.traceDegraded = false;
    this.degradationReasons = [];
  }

  public redactAuthenticationText(text: string): string {
    return this.authRedactor.redact(text);
  }

  private isTracing = false;
  private traceDiscardPromise: Promise<void> | null = null;
  private traceDegraded = false;
  private rrwebDegraded = true; // rrweb gracefully marked degraded by default unless explicit injector active
  private degradationReasons: string[] = [];

  private readonly projectId: string;
  private readonly runId: string;
  private readonly taskId: string | null;

  constructor(options: SessionRecorderOptions) {
    if (!options?.projectId || !isValidUuid(options.projectId)) {
      throw new Error(
        `SessionRecorder requires a valid UUID 'projectId', got: ${options?.projectId}`,
      );
    }
    if (!options?.runId || !isValidUuid(options.runId)) {
      throw new Error(
        `SessionRecorder requires a valid UUID 'runId', got: ${options?.runId}`,
      );
    }
    if (options.taskId && !isValidUuid(options.taskId)) {
      throw new Error(
        `SessionRecorder 'taskId' must be a valid UUID or null, got: ${options.taskId}`,
      );
    }

    this.projectId = options.projectId;
    this.runId = options.runId;
    this.taskId = options.taskId ?? null;
    this.isPageAllowed = options.isPageAllowed;
    this.isUrlAllowed = options.isUrlAllowed;
    this.maxConsoleSummary = options.maxConsoleSummary || 50;
    this.maxNetworkSummary = options.maxNetworkSummary || 100;
    this.maxConsoleBuffer = options.maxConsoleBuffer || 500;
    this.maxNetworkBuffer = options.maxNetworkBuffer || 1000;
    this.artifactsDir = options.artifactsDir || null;
    this.actionAuditPath = this.artifactsDir
      ? path.join(this.artifactsDir, `action-audit-${randomUUID()}.ndjson`)
      : null;

    if (this.artifactsDir && !fs.existsSync(this.artifactsDir)) {
      fs.mkdirSync(this.artifactsDir, { recursive: true });
    }
  }

  public getProjectId(): string {
    return this.projectId;
  }

  public getRunId(): string {
    return this.runId;
  }

  public getTaskId(): string | null {
    return this.taskId;
  }

  private buildActionAuditLine(entry: ActionAuditEntry): string | null {
    if (!this.actionAuditPath) return null;
    if (
      !isValidUuid(entry.attemptId) ||
      ![
        'navigate',
        'click',
        'type_text',
        'select_option',
        'press',
        'scroll',
      ].includes(entry.tool) ||
      !['intent', 'settlement'].includes(entry.phase) ||
      (entry.phase === 'settlement' && entry.outcome === undefined) ||
      (entry.actionId != null && !isValidUuid(entry.actionId)) ||
      (entry.outcome !== undefined &&
        ![
          'succeeded',
          'failed',
          'denied',
          'cancelled',
          'blocked',
          'unknown',
        ].includes(entry.outcome))
    )
      throw new Error('ACTION_AUDIT_INVALID_METADATA');
    const safeReason =
      entry.reasonCode === null || entry.reasonCode === undefined
        ? null
        : /^[A-Z0-9_]{1,80}$/.test(entry.reasonCode)
          ? entry.reasonCode
          : 'UNRECOGNIZED_REASON';
    const row = {
      schema: 1,
      attemptId: entry.attemptId,
      projectId: this.projectId,
      runId: this.runId,
      taskId: this.taskId,
      phase: entry.phase,
      tool: entry.tool,
      outcome: entry.outcome ?? null,
      reasonCode: safeReason,
      actionId: isValidUuid(entry.actionId) ? entry.actionId : null,
      at: new Date().toISOString(),
    };
    return JSON.stringify(row) + '\n';
  }

  /** Synchronously durable intent and settlement records. Never include
   * tool arguments, URLs, credentials, DOM, exception or provider bodies.
   * An unmatched intent means the action outcome is UNKNOWN, not safe to retry.
   */
  public recordActionAudit(entry: ActionAuditEntry): void {
    const line = this.buildActionAuditLine(entry);
    if (!line || !this.actionAuditPath) return;
    const fd = fs.openSync(this.actionAuditPath, 'a', 0o600);
    try {
      fs.writeSync(fd, line);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Asynchronously durable write-ahead intent/settlement record (fsynced off the main thread). */
  public async recordActionAuditAsync(entry: ActionAuditEntry): Promise<void> {
    const line = this.buildActionAuditLine(entry);
    if (!line || !this.actionAuditPath) return;
    const handle = await fsPromises.open(this.actionAuditPath, 'a', 0o600);
    try {
      await handle.writeFile(line, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /** Install an answer just for the dispatch. An old cleanup cannot clear a newer answer. */
  public answerDialogsWith(
    page: Page,
    answer: DialogAnswer,
    signal?: AbortSignal,
  ): () => void {
    const scope: DialogWindow = {
      answer,
      allowedAtDispatch: canAcceptDialog(answer),
      used: false,
    };
    const revoke = () => {
      if (this.dialogAnswers.get(page) === scope)
        this.dialogAnswers.delete(page);
      signal?.removeEventListener('abort', revoke);
    };
    if (!signal?.aborted) {
      this.dialogAnswers.set(page, scope);
      signal?.addEventListener('abort', revoke, { once: true });
    }
    return revoke;
  }

  /** Observe native decision replies started on this page during the write.
   * This neither grants an answer nor depends on the drained snapshot queue. */
  public watchWriteDialogReplies(page: Page): {
    isConfirmed(): boolean;
    stop(): void;
  } {
    const replies: WriteDialogReplies = { pending: 0, failed: false };
    this.writeDialogReplies.set(page, replies);
    return {
      isConfirmed: () => replies.pending === 0 && !replies.failed,
      stop: () => {
        if (this.writeDialogReplies.get(page) === replies)
          this.writeDialogReplies.delete(page);
      },
    };
  }

  /** Settled dialog reply attempts on this page since the last call. */
  public takeDialogs(page: Page): DialogRecord[] {
    const records = this.dialogRecords.get(page) ?? [];
    this.dialogRecords.delete(page);
    return records;
  }

  /** Browser download facts since the last observation; never reads file bytes. */
  public async takeDownloads(
    page: Page,
    waitMs = DOWNLOAD_SETTLE_WAIT_MS,
  ): Promise<DownloadNote[]> {
    const pending = [...(this.pendingDownloads.get(page) ?? [])];
    if (pending.length && waitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return this.takeQueuedDownloads(page);
  }

  /** Drain only facts already queued, without starting any asynchronous wait. */
  public takeQueuedDownloads(page: Page): DownloadNote[] {
    const queue = this.downloadQueues.get(page) ?? [];
    this.downloadQueues.delete(page);
    for (const record of queue) record.queued = false;
    return queue.map(({ note }) => ({ ...note }));
  }

  private safeDownloadUrl(value: string): string {
    try {
      const url = new URL(sanitizeUrl(this.redactAuthenticationText(value)));
      if (url.protocol !== 'http:' && url.protocol !== 'https:')
        return '[non-http download URL]';
      url.username = '';
      url.password = '';
      url.hash = '';
      // URL serialization percent-encodes the redaction marker; show it as
      // the plain [redacted] the model reads everywhere else.
      return sanitizeText(url.toString())
        .replace(/%5Bredacted%5D/gi, '[redacted]')
        .slice(0, 8192);
    } catch {
      return '[download URL unavailable]';
    }
  }

  private enqueueDownload(page: Page, record: TrackedDownload): void {
    // Download completion may arrive after close replaced the page caches.
    if (this.taskDataCleared || record.queued) return;
    const queue = this.downloadQueues.get(page) ?? [];
    queue.push(record);
    while (queue.length > MAX_DOWNLOAD_RECORDS) {
      const removed = queue.shift();
      if (removed) removed.queued = false;
    }
    record.queued = queue.includes(record);
    this.downloadQueues.set(page, queue);
  }

  private recordDownload(page: Page, download: Download): void {
    const filename = (() => {
      try {
        return sanitizeText(
          this.redactAuthenticationText(download.suggestedFilename()),
        ).slice(0, 260);
      } catch {
        return 'download';
      }
    })();
    const record: TrackedDownload = {
      note: {
        suggestedFilename: filename || 'download',
        url: this.safeDownloadUrl(download.url()),
        status: 'started',
        failureReason: null,
      },
      queued: false,
    };
    this.enqueueDownload(page, record);
    const pending = this.pendingDownloads.get(page) ?? new Set<Promise<void>>();
    // The self-reference is used after await to remove the pending marker.
    let task!: Promise<void>;
    // eslint-disable-next-line prefer-const -- promise cleanup closes over task
    task = (async () => {
      try {
        const failure = await download.failure();
        if (failure) {
          record.note.status = 'failed';
          record.note.failureReason = sanitizeText(
            this.redactAuthenticationText(failure),
          ).slice(0, 300);
        } else {
          if (!this.taskDataCleared) {
            try {
              const filePath = await download.path();
              record.note.contentSummary = this.redactAuthenticationText(
                sanitizeText(
                  scrubCaptionAssignments(
                    await summarizeDownloadedFile(filePath, filename),
                  ),
                ),
              );
            } catch {
              record.note.contentSummary =
                '内容未解析：下载文件路径不可用或读取失败';
            }
          }
          // Set last: an observation must not report a finished download
          // before its content can be read.
          record.note.status = 'completed';
          record.note.failureReason = null;
        }
      } catch {
        record.note.status = 'failed';
        record.note.failureReason = '浏览器未能确认下载结果';
      }
      // Playwright's temporary download is removed after the bounded content
      // summary has been attempted; file bytes never enter the artifact store.
      try {
        await download.delete();
      } catch {
        // Context shutdown also removes Playwright's temporary downloads.
      }
      this.enqueueDownload(page, record);
      pending.delete(task);
    })();
    pending.add(task);
    this.pendingDownloads.set(page, pending);
  }

  private discardDownload(download: Download): void {
    void Promise.resolve()
      .then(() => download.failure())
      .catch(() => undefined)
      .then(() => download.delete())
      .catch(() => undefined);
  }

  /** Subscribe at context scope even if none of its pages exist yet. */
  public attachDialogListener(context: BrowserContext): void {
    if (this.dialogContext === context) return;
    if (this.dialogContext)
      throw new Error(
        'SessionRecorder cannot listen to multiple browser contexts',
      );
    this.dialogContext = context;

    // Playwright emits on the context first and again on the page, if known.
    // With a listener present Playwright leaves every reply to us.
    const onDialog = (dialog: Dialog) => {
      void this.answerDialog(dialog.page(), dialog, context);
    };
    const onContextClose = () => this.detachDialogListener();
    this.dialogListener = onDialog;
    this.dialogContextCloseListener = onContextClose;
    context.on('dialogclosed', this.onDialogClosed);
    context.on('dialog', onDialog);
    context.once('close', onContextClose);
  }

  private detachDialogListener(): void {
    const context = this.dialogContext;
    if (!context) return;
    try {
      if (this.dialogListener) context.off('dialog', this.dialogListener);
    } catch {
      // A closing context must not prevent the recorder from being cleared.
    }
    try {
      context.off('dialogclosed', this.onDialogClosed);
    } catch {
      // Ignore listener cleanup errors after context shutdown.
    }
    try {
      if (this.dialogContextCloseListener)
        context.off('close', this.dialogContextCloseListener);
    } catch {
      // Ignore listener cleanup errors after context shutdown.
    }
    this.dialogContext = null;
    this.dialogListener = null;
    this.dialogContextCloseListener = null;
  }

  private async answerDialog(
    page: Page | null,
    dialog: Dialog,
    context: BrowserContext,
  ): Promise<void> {
    const type = dialog.type() as DialogRecord['type'];
    // Attribute the RPC at start, not at settlement: it can outlive the
    // action. Beforeunload can block its navigation; alerts aren't choices.
    const writeReplies =
      page &&
      (type === 'confirm' || type === 'prompt' || type === 'beforeunload')
        ? this.writeDialogReplies.get(page)
        : undefined;
    if (writeReplies) writeReplies.pending++;
    const scope = page ? this.dialogAnswers.get(page) : undefined;
    const answer = scope?.answer;
    let accept = false;
    let reason = '这一步没有要求确认，默认点了取消';
    if (type === 'alert') {
      accept = true;
      reason = '提示框只有「确定」';
    } else if (type === 'beforeunload') {
      accept = answer?.kind === 'navigate';
      reason = accept
        ? '离开页面的确认，按继续离开处理'
        : '没有正在执行的导航，不确认离开页面';
    } else if (type === 'confirm' || type === 'prompt') {
      if (scope && answer?.kind === 'accept') {
        if (scope.used) {
          reason = '这一步的确认授权已用过，后续弹窗默认点取消';
        } else {
          // Consume before the first await, including when the reply fails.
          scope.used = true;
          const allowedNow = canAcceptDialog(answer);
          accept = scope.allowedAtDispatch && allowedNow;
          reason = accept
            ? '按这一步的要求点了确定'
            : '只读会话或不在写入范围内，确认框和输入框一律点取消';
        }
      } else if (answer?.kind === 'dismiss') {
        reason = '按这一步的要求点了取消';
      }
    }
    const pageAllowed = !page || this.isPageTelemetryAllowed(page);
    let message = '';
    if (page && pageAllowed) {
      try {
        message = this.suppressPrivateTelemetry
          ? '（登录过程中的弹窗，内容不记录）'
          : sanitizeText(this.redactAuthenticationText(dialog.message()));
      } catch {
        // An unreadable message must not interfere with answering the dialog.
      }
    }
    const targetClosed = () => context.isClosed() || page?.isClosed() === true;
    let confirmed = false;
    try {
      const closedBeforeReply = targetClosed();
      if (accept) {
        const promptText =
          type === 'prompt' && answer?.kind === 'accept'
            ? (answer.promptText ?? dialog.defaultValue())
            : undefined;
        await dialog.accept(promptText);
      } else {
        await dialog.dismiss();
      }
      // Playwright 1.63 dismiss() swallows TargetClosedError. A normal
      // dismiss emits dialogclosed for this Dialog before its RPC returns.
      confirmed =
        !closedBeforeReply &&
        !targetClosed() &&
        (accept || this.closedDialogs.has(dialog));
    } catch {
      // Leave the reply unconfirmed; do not record raw driver errors.
    }
    if (writeReplies) {
      writeReplies.pending--;
      if (!confirmed) writeReplies.failed = true;
    }
    // A dialog without a page or from a disallowed origin has no safe snapshot
    // to attribute it to, and must not linger into a later allowed navigation.
    if (!page || !pageAllowed) return;
    const records = this.dialogRecords.get(page) ?? [];
    records.push({
      type,
      message: message.slice(0, 500),
      outcome: confirmed && accept ? 'accepted' : 'dismissed',
      reason: confirmed ? reason : DIALOG_REPLY_UNCONFIRMED_REASON,
    });
    this.dialogRecords.set(page, records.slice(-MAX_DIALOG_RECORDS));
  }

  public getActionAuditPath(): string | null {
    return this.actionAuditPath;
  }

  private isPageTelemetryAllowed(page: Page): boolean {
    if (this.isPageAllowed) {
      try {
        return this.isPageAllowed(page);
      } catch {
        return false;
      }
    }
    if (this.isUrlAllowed) {
      try {
        const url =
          typeof (page as { url?: unknown }).url === 'function'
            ? page.url()
            : '';
        return Boolean(url) && this.isUrlAllowed(url);
      } catch {
        return false;
      }
    }
    return true;
  }

  private isAllowedUrl(url: string): boolean {
    if (!this.isUrlAllowed) return true;
    try {
      return this.isUrlAllowed(url);
    } catch {
      return false;
    }
  }

  private isMainFrameNavigationRequest(page: Page, req: Request): boolean {
    let isNav: boolean;
    try {
      isNav =
        typeof (req as { isNavigationRequest?: unknown })
          .isNavigationRequest === 'function' && req.isNavigationRequest();
    } catch {
      return false;
    }
    if (!isNav) return false;
    if (
      typeof (req as { frame?: unknown }).frame !== 'function' ||
      typeof (page as { mainFrame?: unknown }).mainFrame !== 'function'
    ) {
      return true;
    }
    try {
      return req.frame() === page.mainFrame();
    } catch {
      // Playwright 1.63 popup race: a newly opened popup's initial navigation
      // request may throw on req.frame() before the frame is attached. Treat
      // it as a main-frame navigation so target-URL filtering still runs.
      return true;
    }
  }

  private isNetworkEventAllowed(
    page: Page,
    req: Request,
    responseUrl?: string,
  ): boolean {
    if (!this.isPageAllowed && !this.isUrlAllowed) return true;
    if (this.isMainFrameNavigationRequest(page, req) && this.isUrlAllowed) {
      let requestUrl: string;
      try {
        requestUrl = req.url();
      } catch {
        return false;
      }
      if (!this.isAllowedUrl(requestUrl)) return false;
      if (responseUrl !== undefined && !this.isAllowedUrl(responseUrl)) {
        return false;
      }
      return true;
    }
    return this.isPageTelemetryAllowed(page);
  }

  private discardTrackedRequest(req: Request): void {
    this.requestStartedAt.delete(req);
    this.recordingNetworkByRequest.delete(req);
  }

  /** Attaches telemetry, with page-level dialog handling for standalone use. */
  public attachToPage(page: Page): void {
    if (!this.dialogContext) {
      page.on('dialogclosed', this.onDialogClosed);
      page.on('dialog', (dialog) => {
        if (!this.dialogContext)
          void this.answerDialog(page, dialog, page.context());
      });
    }
    page.on('download', (download: Download) => {
      try {
        if (
          this.suppressPrivateTelemetry ||
          !this.isPageTelemetryAllowed(page)
        ) {
          this.discardDownload(download);
        } else {
          this.recordDownload(page, download);
        }
      } catch {
        this.discardDownload(download);
      }
    });
    page.on('console', (msg) => {
      if (this.suppressPrivateTelemetry || !this.isPageTelemetryAllowed(page))
        return;
      try {
        const rawText = msg.text();
        const redacted = this.redactAuthenticationText(rawText);
        const text = sanitizeText(redacted);
        const recordingText = redacted === rawText ? text : '[REDACTED]';
        const entry = `[${msg.type()}] ${text}`;
        if (this.consoleLogs.length >= this.maxConsoleBuffer) {
          this.consoleLogs.shift();
          this.recordDegradation(
            'Console buffer limit exceeded (500 logs max)',
          );
        }
        this.consoleLogs.push(entry.slice(0, 1000));
        this.appendRecordingConsole({
          at: new Date().toISOString(),
          level:
            msg.type() === 'error'
              ? 'error'
              : msg.type() === 'warning'
                ? 'warn'
                : msg.type() === 'info'
                  ? 'info'
                  : 'log',
          source: 'console',
          text: recordingText.slice(0, 500),
        });
      } catch {
        // Ignore logging failures
      }
    });

    page.on('pageerror', (err) => {
      if (this.suppressPrivateTelemetry || !this.isPageTelemetryAllowed(page))
        return;
      try {
        const rawText = err.message || String(err);
        const redacted = this.redactAuthenticationText(rawText);
        const text = sanitizeText(redacted);
        const recordingText = redacted === rawText ? text : '[REDACTED]';
        const entry = `[error] ${text}`;
        if (this.consoleLogs.length >= this.maxConsoleBuffer) {
          this.consoleLogs.shift();
          this.recordDegradation(
            'Console buffer limit exceeded (500 logs max)',
          );
        }
        this.consoleLogs.push(entry.slice(0, 1000));
        this.appendRecordingConsole({
          at: new Date().toISOString(),
          level: 'error',
          source: 'pageerror',
          text: recordingText.slice(0, 500),
        });
      } catch {
        // Error handling and logging must not propagate to page execution.
      }
    });

    page.on('request', (req: Request) => {
      if (this.suppressPrivateTelemetry) return;
      try {
        if (!this.isNetworkEventAllowed(page, req)) {
          this.blockedRequests.add(req);
          return;
        }
        const sanitizedUrl = sanitizeUrl(
          this.redactAuthenticationText(req.url()),
        );
        this.requestStartedAt.set(req, Date.now());
        this.startRecordingNetworkEntry(req);
        // Record the human/model-facing summary entry.
        this.appendNetworkEntry(
          {
            at: new Date().toISOString(),
            url: sanitizedUrl.slice(0, 8192),
            method: req.method().slice(0, 20),
            status: null,
            failed: false,
            durationMs: null,
            resourceType: req.resourceType().slice(0, 40),
            summary: `[REQ] ${req.method()} ${sanitizedUrl}`.slice(0, 1000),
          },
          page,
          req,
        );
      } catch {
        // Non-blocking
      }
    });

    page.on('response', (res: Response) => {
      if (this.suppressPrivateTelemetry) return;
      try {
        const req = res.request();
        const resUrl = res.url();
        if (
          this.blockedRequests.has(req) ||
          !this.isNetworkEventAllowed(page, req, resUrl)
        ) {
          this.discardTrackedRequest(req);
          return;
        }
        const sanitizedUrl = sanitizeUrl(this.redactAuthenticationText(resUrl));
        const durationMs = this.durationFor(req);
        this.finishRecordingNetworkEntry(req, {
          status: res.status(),
          failed: !res.ok(),
          durationMs,
        });
        this.appendNetworkEntry(
          {
            at: new Date().toISOString(),
            url: sanitizedUrl.slice(0, 8192),
            method: req.method().slice(0, 20),
            status: res.status(),
            failed: !res.ok(),
            durationMs,
            resourceType: req.resourceType().slice(0, 40),
            summary: `[${res.status()}] ${req.method()} ${sanitizedUrl}`.slice(
              0,
              1000,
            ),
          },
          page,
          req,
        );
      } catch {
        // Non-blocking
      }
    });

    page.on('requestfailed', (req: Request) => {
      if (this.suppressPrivateTelemetry) return;
      try {
        if (
          this.blockedRequests.has(req) ||
          !this.isNetworkEventAllowed(page, req)
        ) {
          this.discardTrackedRequest(req);
          return;
        }
        const sanitizedUrl = sanitizeUrl(
          this.redactAuthenticationText(req.url()),
        );
        const failure = this.redactAuthenticationText(
          req.failure()?.errorText || 'Unknown',
        );
        const durationMs = this.durationFor(req);
        this.finishRecordingNetworkEntry(req, {
          status: null,
          failed: true,
          durationMs,
        });
        this.appendNetworkEntry(
          {
            at: new Date().toISOString(),
            url: sanitizedUrl.slice(0, 8192),
            method: req.method().slice(0, 20),
            status: null,
            failed: true,
            durationMs,
            resourceType: req.resourceType().slice(0, 40),
            summary:
              `[FAILED] ${req.method()} ${sanitizedUrl} - ${failure}`.slice(
                0,
                1000,
              ),
          },
          page,
          req,
        );
      } catch {
        // Non-blocking
      }
    });
  }

  private networkRequestId(req: Request): string {
    let id = this.networkRequestIds.get(req);
    if (!id) {
      id = `request-${++this.nextNetworkRequestId}`;
      this.networkRequestIds.set(req, id);
    }
    return id;
  }

  private appendNetworkEntry(
    entry: NetworkEntry,
    page: Page,
    req: Request,
  ): void {
    entry = {
      ...entry,
      url: this.redactAuthenticationText(entry.url),
      summary: this.redactAuthenticationText(entry.summary ?? ''),
    };
    this.networkEntryPages.set(entry, page);
    this.networkEntryRequests.set(entry, req);
    if (this.networkEntries.length >= this.maxNetworkBuffer) {
      this.networkEntries.shift();
      this.recordDegradation('Network buffer limit reached (1000 entries max)');
    }
    this.networkEntries.push(entry);
  }

  private durationFor(request: Request): number | null {
    const started = this.requestStartedAt.get(request);
    if (started === undefined) return null;
    this.requestStartedAt.delete(request);
    return Math.max(0, Date.now() - started);
  }

  private appendRecordingConsole(entry: ConsoleEntry): void {
    if (this.suppressPrivateTelemetry) return;
    if (this.consoleEntries.length >= this.maxRecordingEntries) {
      this.consoleEntries.shift();
      this.consoleRecordingTruncated = true;
    }
    this.consoleEntries.push(entry);
  }

  private recordingNetworkUrl(raw: string): string | null {
    try {
      const parsed = new URL(this.redactAuthenticationText(raw));
      if (!['http:', 'https:'].includes(parsed.protocol)) return null;
      return `${parsed.origin}${parsed.pathname}`.slice(0, 2000);
    } catch {
      return null;
    }
  }

  private startRecordingNetworkEntry(req: Request): void {
    if (this.suppressPrivateTelemetry) return;
    const url = this.recordingNetworkUrl(req.url());
    if (!url) return;
    if (this.recordingNetworkEntries.length >= this.maxRecordingEntries) {
      this.recordingNetworkEntries.shift();
      this.networkRecordingTruncated = true;
    }
    const entry: NetworkEntry = {
      at: new Date().toISOString(),
      method: req.method().slice(0, 20),
      url,
      resourceType: req.resourceType().slice(0, 40),
      status: null,
      failed: false,
      durationMs: null,
    };
    this.recordingNetworkEntries.push(entry);
    this.recordingNetworkByRequest.set(req, entry);
  }

  private finishRecordingNetworkEntry(
    req: Request,
    result: Pick<NetworkEntry, 'status' | 'failed' | 'durationMs'>,
  ): void {
    const entry = this.recordingNetworkByRequest.get(req);
    if (!entry) return;
    this.recordingNetworkByRequest.delete(req);
    entry.status = result.status;
    entry.failed = result.failed;
    entry.durationMs = result.durationMs;
  }

  public getRecordingConsoleEntries(): ConsoleEntry[] {
    return this.consoleEntries.map((entry) => ({ ...entry }));
  }

  public getRecordingNetworkEntries(): NetworkEntry[] {
    return this.recordingNetworkEntries.map((entry) => ({ ...entry }));
  }

  public getRecordingNotes(): string[] {
    return [
      ...(this.consoleRecordingTruncated
        ? ['Console entries were truncated to the latest 2000.']
        : []),
      ...(this.networkRecordingTruncated
        ? ['Network entries were truncated to the latest 2000.']
        : []),
    ];
  }

  private recordDegradation(reason: string): void {
    if (!this.degradationReasons.includes(reason)) {
      this.degradationReasons.push(reason);
    }
  }

  /**
   * Starts Playwright tracing on a BrowserContext.
   */
  public async startTrace(context: BrowserContext): Promise<void> {
    try {
      await context.tracing.start({
        screenshots: true,
        snapshots: true,
        sources: false,
      });
      this.isTracing = true;
    } catch (err) {
      this.traceDegraded = true;
      this.recordDegradation(
        `Failed to start Playwright trace: ${(err as Error).message}`,
      );
    }
  }

  /** Stop and discard traces once storage makes page pixels/DOM sensitive. */
  public discardTrace(context: BrowserContext): Promise<void> {
    if (this.traceDiscardPromise) return this.traceDiscardPromise;
    if (!this.isTracing) return Promise.resolve();
    this.isTracing = false;
    this.traceDegraded = true;
    this.recordDegradation(
      'Playwright trace was discarded because sensitive sessionStorage was present.',
    );
    this.traceDiscardPromise = context.tracing.stop().then(
      () => {},
      () => {},
    );
    return this.traceDiscardPromise;
  }

  /**
   * Stops Playwright tracing and persists trace artifact.
   */
  public async stopTrace(
    context: BrowserContext,
    fileName?: string,
  ): Promise<Artifact | null> {
    if (!this.isTracing) return null;
    this.isTracing = false;

    const traceId = randomUUID();
    const traceName = fileName || `trace-${traceId}.zip`;
    const targetPath = this.artifactsDir
      ? path.join(this.artifactsDir, traceName)
      : path.join('/tmp', traceName);

    try {
      await context.tracing.stop({ path: targetPath });
      const stats = await fsPromises.stat(targetPath);

      // Check max trace size limit (50MB)
      const isTooLarge = stats.size > 50 * 1024 * 1024;
      if (isTooLarge) {
        this.traceDegraded = true;
        this.recordDegradation(
          'ARTIFACT_TOO_LARGE: Playwright trace exceeded 50MB capacity limit',
        );
      }

      const sha256 = await hashFileSha256(targetPath);

      const artifact: Artifact = {
        id: traceId,
        projectId: this.projectId,
        runId: this.runId,
        kind: 'trace',
        status: isTooLarge ? 'degraded' : 'available',
        bytes: stats.size,
        sha256,
        contentUrl: `file://${targetPath}`,
        redaction: 'applied',
        error: isTooLarge
          ? 'ARTIFACT_TOO_LARGE: Playwright trace exceeded 50MB capacity limit'
          : null,
        createdAt: new Date().toISOString(),
        taskId: this.taskId,
        stepId: null,
        caseId: null,
        snapshotId: null,
      };

      const validation = validateContract('Artifact', artifact);
      if (!validation.success) {
        const errorDetails = validation.errors
          .map((e) => `${e.instancePath} ${e.message}`)
          .join(', ');
        throw new Error(
          `Generated trace Artifact violated contract schema: ${errorDetails}`,
        );
      }

      return artifact;
    } catch (err) {
      this.traceDegraded = true;
      this.recordDegradation(
        `Failed to save Playwright trace: ${(err as Error).message}`,
      );
      return null;
    }
  }

  private async captureViewportViaCdp(
    page: Page,
    cdpContext: Pick<BrowserContext, 'newCDPSession'>,
    timeoutMs: number,
  ): Promise<Buffer | null> {
    const deadline = Date.now() + Math.max(1, Math.floor(timeoutMs));
    let cdpSession: Awaited<
      ReturnType<BrowserContext['newCDPSession']>
    > | null = null;
    let aborted = false;
    const sessionPromise = cdpContext.newCDPSession(page);
    void sessionPromise
      .then((created) => {
        if (aborted && !cdpSession) {
          return created.detach().catch(() => {});
        }
        return undefined;
      })
      .catch(() => {});
    try {
      const createRemaining = deadline - Date.now();
      if (createRemaining <= 0) {
        aborted = true;
        return null;
      }
      cdpSession = await withLocalTimeout(
        sessionPromise,
        createRemaining,
        'CDP session creation timed out',
      );
      const sendRemaining = deadline - Date.now();
      if (sendRemaining <= 0) {
        return null;
      }
      const response = (await withLocalTimeout(
        cdpSession.send('Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
        }),
        sendRemaining,
        'CDP Page.captureScreenshot timed out',
      )) as { data?: unknown };
      if (typeof response?.data !== 'string' || response.data.length === 0) {
        return null;
      }
      const decoded = Buffer.from(response.data, 'base64');
      return decoded.length > 0 ? decoded : null;
    } catch {
      aborted = true;
      return null;
    } finally {
      aborted = true;
      if (cdpSession) {
        await cdpSession.detach().catch(() => {});
      }
    }
  }

  /**
   * Takes screenshot, computes SHA-256 and writes to artifact dir if configured.
   */
  public async captureScreenshot(
    page: Page,
    options: {
      fullPage?: boolean;
      timeout?: number;
      redaction?: 'applied' | 'not_needed';
    } = {},
  ): Promise<Artifact> {
    const screenshotId = randomUUID();
    const startedAt = Date.now();
    const totalTimeout = options.timeout;
    // `caret: 'hide'` (Playwright's default) writes `caret-color` into the
    // active input's inline style and restores it, which trips the DOM
    // witness and makes the observation the model is acting on look stale.
    // Evidence screenshots keep the caret instead.
    let fullPage = options.fullPage ?? true;
    let downgradeReason: string | null = null;
    if (fullPage) {
      try {
        if (typeof page.evaluate !== 'function')
          throw new Error('Screenshot dimension probe unavailable');
        const probeTimeoutMs =
          totalTimeout !== undefined
            ? Math.min(
                DIMENSION_PROBE_TIMEOUT_MS,
                Math.max(1, totalTimeout - (Date.now() - startedAt)),
              )
            : DIMENSION_PROBE_TIMEOUT_MS;
        const dimensions = await withLocalTimeout(
          page.evaluate(() => {
            const root = document.documentElement;
            const body = document.body;
            return {
              width: Math.max(
                root?.scrollWidth ?? 0,
                body?.scrollWidth ?? 0,
                window.innerWidth,
              ),
              height: Math.max(
                root?.scrollHeight ?? 0,
                body?.scrollHeight ?? 0,
                window.innerHeight,
              ),
            };
          }),
          probeTimeoutMs,
          'Screenshot dimension probe timed out',
        );
        if (
          !dimensions ||
          !Number.isFinite(dimensions.width) ||
          !Number.isFinite(dimensions.height) ||
          dimensions.height > MAX_FULL_PAGE_SCREENSHOT_HEIGHT_PX ||
          dimensions.width * dimensions.height > MAX_FULL_PAGE_SCREENSHOT_PIXELS
        ) {
          fullPage = false;
          downgradeReason =
            'FULL_PAGE_SCREENSHOT_DOWNGRADED: page exceeds safe full-page dimensions; captured viewport only.';
        }
      } catch {
        fullPage = false;
        downgradeReason =
          'FULL_PAGE_SCREENSHOT_DOWNGRADED: page dimensions were unavailable or timed out; captured viewport only.';
      }
    }
    const captureViewportWithCdpFallback = async (): Promise<Buffer> => {
      const remainingBeforeViewport =
        totalTimeout !== undefined
          ? totalTimeout - (Date.now() - startedAt)
          : undefined;
      if (
        remainingBeforeViewport !== undefined &&
        remainingBeforeViewport <= 0
      ) {
        throw new Error('Viewport screenshot budget exhausted');
      }
      const cdpContext = getCdpSessionContext(page);
      let viewportTimeout =
        remainingBeforeViewport !== undefined
          ? Math.max(1, remainingBeforeViewport)
          : undefined;
      if (
        cdpContext &&
        remainingBeforeViewport !== undefined &&
        remainingBeforeViewport > CDP_SCREENSHOT_MIN_REMAINING_MS + 400
      ) {
        const cdpReserveMs = Math.min(
          CDP_SCREENSHOT_RESERVE_MAX_MS,
          Math.max(
            CDP_SCREENSHOT_MIN_REMAINING_MS + 200,
            Math.floor(remainingBeforeViewport * CDP_SCREENSHOT_RESERVE_RATIO),
          ),
        );
        viewportTimeout = Math.max(1, remainingBeforeViewport - cdpReserveMs);
      }
      try {
        return await page.screenshot({
          fullPage: false,
          caret: 'initial',
          animations: 'disabled',
          ...(viewportTimeout !== undefined
            ? { timeout: viewportTimeout }
            : {}),
        });
      } catch (viewportError) {
        if (isPageOrBrowserGone(page)) {
          throw viewportError;
        }
        const remainingForCdp =
          totalTimeout !== undefined
            ? totalTimeout - (Date.now() - startedAt)
            : CDP_SCREENSHOT_DEFAULT_TIMEOUT_MS;
        if (!cdpContext || remainingForCdp <= CDP_SCREENSHOT_MIN_REMAINING_MS) {
          throw viewportError;
        }
        const cdpBuffer = await this.captureViewportViaCdp(
          page,
          cdpContext,
          remainingForCdp,
        );
        if (!cdpBuffer) {
          throw viewportError;
        }
        downgradeReason =
          'FULL_PAGE_SCREENSHOT_DOWNGRADED: viewport screenshot timed out or failed; captured via CDP fallback.';
        return cdpBuffer;
      }
    };
    // Evidence screenshots keep the caret instead.
    let buffer: Buffer;
    if (fullPage) {
      const availableAfterProbe =
        totalTimeout !== undefined
          ? Math.max(1, totalTimeout - (Date.now() - startedAt))
          : undefined;
      const firstAttemptTimeout =
        availableAfterProbe !== undefined
          ? Math.max(
              1,
              Math.floor(
                availableAfterProbe * FULL_PAGE_SCREENSHOT_BUDGET_RATIO,
              ),
            )
          : undefined;
      try {
        buffer = await page.screenshot({
          fullPage: true,
          caret: 'initial',
          ...(firstAttemptTimeout !== undefined
            ? { timeout: firstAttemptTimeout }
            : {}),
        });
      } catch (firstError) {
        if (isPageOrBrowserGone(page)) {
          throw firstError;
        }
        const remainingTimeout =
          totalTimeout !== undefined
            ? totalTimeout - (Date.now() - startedAt)
            : undefined;
        if (remainingTimeout !== undefined && remainingTimeout <= 0) {
          throw firstError;
        }
        buffer = await captureViewportWithCdpFallback();
        downgradeReason ??=
          'FULL_PAGE_SCREENSHOT_DOWNGRADED: full-page screenshot timed out or failed; captured viewport only.';
      }
    } else {
      buffer = await captureViewportWithCdpFallback();
    }
    const sha256 = createHash('sha256').update(buffer).digest('hex');

    let storageUri = `memory://${screenshotId}.png`;
    if (this.artifactsDir) {
      const filePath = path.join(
        this.artifactsDir,
        `screenshot-${screenshotId}.png`,
      );
      await fsPromises.writeFile(filePath, buffer);
      // Windows drive paths (E:\\...) are not valid URI references when
      // concatenated after file://. Use Node's canonical URL encoder so the
      // Artifact contract accepts it and fileURLToPath can read it back.
      storageUri = pathToFileURL(filePath).href;
    }

    const artifact: Artifact = {
      id: screenshotId,
      projectId: this.projectId,
      runId: this.runId,
      kind: 'screenshot',
      status: downgradeReason ? 'degraded' : 'available',
      bytes: buffer.length,
      sha256,
      contentUrl: storageUri,
      redaction: options.redaction ?? 'not_needed',
      error: downgradeReason,
      createdAt: new Date().toISOString(),
      taskId: this.taskId,
      stepId: null,
      caseId: null,
      snapshotId: null,
    };

    const validation = validateContract('Artifact', artifact);
    if (!validation.success) {
      const errorDetails = validation.errors
        .map((e) => `${e.instancePath} ${e.message}`)
        .join(', ');
      throw new Error(
        `Generated screenshot Artifact violated contract schema: ${errorDetails}`,
      );
    }

    return artifact;
  }

  public discardScreenshotArtifact(artifact: Artifact): void {
    if (
      artifact.kind !== 'screenshot' ||
      !isValidUuid(artifact.id) ||
      !this.artifactsDir
    )
      return;
    const filePath = path.join(
      this.artifactsDir,
      `screenshot-${artifact.id}.png`,
    );
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // A privacy cleanup must not replace the fixed screenshot refusal.
    }
  }

  /**
   * Retrieves sanitized summaries for BrowserSnapshot.
   */
  public getSnapshotSummaries(): {
    networkSummary: NetworkEntry[];
    consoleSummary: string[];
    truncated: boolean;
    redacted: boolean;
    degraded: boolean;
    degradationReasons: string[];
  } {
    const truncated =
      this.consoleLogs.length > this.maxConsoleSummary ||
      this.networkEntries.length > this.maxNetworkSummary;

    return {
      networkSummary: this.networkEntries.slice(-this.maxNetworkSummary),
      consoleSummary: this.consoleLogs.slice(-this.maxConsoleSummary),
      truncated,
      redacted: true,
      degraded:
        this.traceDegraded ||
        this.rrwebDegraded ||
        this.degradationReasons.length > 0,
      degradationReasons: [...this.degradationReasons],
    };
  }

  public getRawConsole(): string[] {
    return [...this.consoleLogs];
  }

  public getRawNetwork(): NetworkEntry[] {
    return [...this.networkEntries];
  }

  public markIdlePollingRequest(req: Request): void {
    this.idlePollingRequests.add(req);
  }

  public getRawNetworkForPages(pages: readonly Page[]): ActionNetworkEntry[] {
    const allowed = new Set(pages);
    return this.networkEntries.flatMap((entry) => {
      const page = this.networkEntryPages.get(entry);
      if (!page || !allowed.has(page)) return [];
      const request = this.networkEntryRequests.get(entry);
      return [
        {
          ...entry,
          ...(request ? { requestId: this.networkRequestId(request) } : {}),
          ...(request && this.idlePollingRequests.has(request)
            ? { idlePolling: true }
            : {}),
        },
      ];
    });
  }
}
