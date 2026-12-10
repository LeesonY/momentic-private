import type { JSHandle, Page, Response, Request } from 'playwright';
import { createHash } from 'node:crypto';
import type { BrowserSnapshot, NodeTarget } from '@localqa/contracts';
import { STABLE_REASON_CODES } from './types.js';
import {
  getSnapshotStateDigest,
  getTrackedMainDocumentGeneration,
  hasPendingMainDocumentNavigation,
  waitForMainDocumentState,
} from './snapshot.js';
import {
  beginWriteDomSettle,
  watchWriteNetwork,
  type DomSettleResult as WriteDomSettleResult,
  type WriteDomOptions,
  type WriteDomSettle,
  type WriteNetworkWatch,
} from './write-observation.js';
export interface DomSettleResult extends WriteDomSettleResult {
  structuralMutations?: number | undefined;
}
export type { WriteDomSettle, WriteNetworkWatch } from './write-observation.js';

function withStructuralMutations(
  result: { stable: boolean; waitedMs: number },
  structuralMutations: number,
): DomSettleResult {
  // Keep structuralMutations non-enumerable so existing callers/tests asserting
  // exact `{ stable, waitedMs }` shape stay 100% backward compatible.
  Object.defineProperty(result, 'structuralMutations', {
    value: structuralMutations,
    enumerable: false,
    configurable: true,
  });
  return result as DomSettleResult;
}

function isNavigationContextDestroyedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /execution context was destroyed|cannot find context with specified id|inspected target navigated or closed/i.test(
    message,
  );
}

function isPageClosedSafe(page: Page): boolean {
  if (typeof (page as { isClosed?: unknown }).isClosed !== 'function') {
    return false;
  }
  try {
    return page.isClosed();
  } catch {
    return true;
  }
}

async function waitForDomContentLoadedBounded(
  page: Page,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (
    timeoutMs <= 0 ||
    signal?.aborted ||
    isPageClosedSafe(page) ||
    typeof (page as { waitForLoadState?: unknown }).waitForLoadState !==
      'function'
  ) {
    return;
  }
  const wait = page
    .waitForLoadState('domcontentloaded', { timeout: timeoutMs })
    .catch(() => {});
  if (!signal) {
    await wait;
    return;
  }
  let onAbort!: () => void;
  try {
    await Promise.race([
      wait,
      new Promise<void>((resolve) => {
        onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export interface WaitOptions {
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * Page-level network activity, observed from Node so it survives a navigation.
 * A single-page app's bootstrap request can start while the document is still
 * parsing, so this is created *before* navigating; the DOM observer is created
 * afterwards, on the new document.
 */
export interface NetworkWatch {
  /** Date.now() of the last finished request, 0 when none has finished. */
  lastFinishedAt(): number;
  /** Date.now() at which each still-open request started. */
  pending(): number[];
  stop(): void;
}

interface ActionHistoryEntry {
  actionKey: string;
  preFingerprint: string;
  postFingerprint: string;
  stateChanged: boolean;
  isBarrier?: boolean;
}

export class WaitAndRecoveryManager {
  private readonly defaultActionTimeoutMs: number;
  private readonly navigationTimeoutMs: number;
  private readonly maxRecoveries: number;
  private readonly maxRepeatedActions: number;

  private recoveryCount = 0;
  private actionHistory: ActionHistoryEntry[] = [];

  constructor(
    options: {
      defaultActionTimeoutMs?: number | undefined;
      navigationTimeoutMs?: number | undefined;
      maxRecoveries?: number | undefined;
      maxRepeatedActions?: number | undefined;
    } = {},
  ) {
    this.defaultActionTimeoutMs = options.defaultActionTimeoutMs || 15000;
    this.navigationTimeoutMs = options.navigationTimeoutMs || 30000;
    this.maxRecoveries = options.maxRecoveries || 2;
    this.maxRepeatedActions = options.maxRepeatedActions || 3;
  }

  /**
   * Navigates to URL waiting for DOMContentLoaded (strictly NO networkidle).
   */
  public async navigate(
    page: Page,
    url: string,
    options: WaitOptions = {},
  ): Promise<Response | null> {
    const timeout = options.timeoutMs ?? this.navigationTimeoutMs;

    if (options.signal?.aborted) {
      throw new Error(STABLE_REASON_CODES.USER_CANCELLED);
    }

    try {
      const response = await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout,
      });

      return response;
    } catch (err) {
      if (options.signal?.aborted) {
        throw new Error(STABLE_REASON_CODES.USER_CANCELLED, { cause: err });
      }
      throw err;
    }
  }

  /**
   * Waits for a state-based condition (no networkidle).
   */
  public async waitForState(
    page: Page,
    condition:
      'dom_ready' | 'navigation' | 'element_visible' | 'spinner_detach',
    options: WaitOptions & { selector?: string; target?: NodeTarget } = {},
  ): Promise<void> {
    const timeout = options.timeoutMs ?? this.defaultActionTimeoutMs;

    if (options.signal?.aborted) {
      throw new Error(STABLE_REASON_CODES.USER_CANCELLED);
    }

    if (condition === 'dom_ready') {
      await page.waitForLoadState('domcontentloaded', { timeout });
      return;
    }

    if (condition === 'navigation') {
      await page.waitForURL('**/*', { waitUntil: 'domcontentloaded', timeout });
      return;
    }

    if (condition === 'element_visible' && options.selector) {
      await page.waitForSelector(options.selector, {
        state: 'visible',
        timeout,
      });
      return;
    }

    if (condition === 'spinner_detach') {
      // FIX-02 pattern: Wait for spinner to detach and ready element to appear
      const spinnerSelector =
        '[data-testid="loading-spinner"], .loading-spinner, .spinner';
      const readySelector = '[data-testid="delayed-content-ready"]';

      try {
        await page.waitForSelector(spinnerSelector, {
          state: 'detached',
          timeout: Math.min(timeout, 10000),
        });
      } catch {
        // Spinner may have already detached
      }

      await page.waitForSelector(readySelector, { state: 'visible', timeout });
      return;
    }
  }

  /**
   * Starts tracking non-idempotent requests so a click's response can be
   * awaited. Must be called before dispatching the click; otherwise a request
   * issued synchronously by the click handler is missed.
   */
  public beginNetworkSettle(
    page: Page,
    options: {
      graceMs?: number | undefined;
      quietMs?: number | undefined;
      maxMs?: number | undefined;
    } = {},
  ): { settle: (signal?: AbortSignal) => Promise<void>; stop: () => void } {
    const graceMs = options.graceMs ?? 250;
    const quietMs = options.quietMs ?? 250;
    const maxMs = options.maxMs ?? 2500;
    let pending: Promise<unknown> | null = null;
    const onRequest = (request: Request) => {
      if (['GET', 'HEAD', 'OPTIONS'].includes(request.method().toUpperCase()))
        return;
      // Resolves with the response (or null on a network failure).
      pending ??= request.response().catch(() => null);
    };
    page.on('request', onRequest);
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      page.off('request', onRequest);
    };
    return {
      stop,
      settle: async (signal?: AbortSignal) => {
        try {
          // A click that triggers a mutating request renders its result
          // (toast, inline error, redirect) a moment after the response.
          // Wait for that response plus a short quiet period so the returned
          // observation can carry it; a click with no such request returns
          // after a short grace. This never blocks an action indefinitely
          // and never treats absence of a response as a failure.
          await new Promise((resolve) => setTimeout(resolve, graceMs));
          if (!pending || signal?.aborted) return;
          await Promise.race([
            pending,
            new Promise((resolve) =>
              setTimeout(resolve, Math.max(0, maxMs - graceMs)),
            ),
          ]);
          if (signal?.aborted) return;
          await new Promise((resolve) => setTimeout(resolve, quietMs));
        } finally {
          stop();
        }
      },
    };
  }

  /** Opt-in write-only observation. The legacy network and DOM waits are unchanged. */
  public watchWriteNetwork(
    page: Page,
    options?: Parameters<typeof watchWriteNetwork>[1],
  ): WriteNetworkWatch {
    return watchWriteNetwork(page, options);
  }

  public beginWriteDomSettle(
    page: Page,
    options: WriteDomOptions,
  ): Promise<WriteDomSettle> {
    return beginWriteDomSettle(page, options);
  }

  /**
   * Watches the page's *structure* while an action takes effect, so the
   * observation is captured after the UI has finished rearranging itself.
   *
   * A click re-renders validation messages with an enter/leave transition: the
   * old message is removed a few hundred milliseconds after the click, and a
   * snapshot taken before that shows a state the user never sees (the 66 run
   * reported "密码已填写却仍提示请输入密码" exactly this way).
   *
   * The criterion is deliberately narrow: only childList mutations (a node
   * added or removed) count as "the page is still changing". Attribute-only
   * changes are Vue/Element transition classes and inline styles, and
   * characterData changes are timers and counters; neither means the page is
   * still rearranging, and treating them as churn made every animated page wait
   * out the cap. A page with no structural change settles immediately.
   */
  /**
   * Starts observing the page's requests. Created before a navigation so a
   * request fired while the document is still parsing is not missed, and
   * released by the caller (`stop`) once the observation is taken.
   */
  public watchNetwork(page: Page): NetworkWatch {
    const pending = new Map<Request, number>();
    let lastFinishedAt = 0;
    const onRequest = (request: Request) => {
      pending.set(request, Date.now());
    };
    const onSettled = (request: Request) => {
      pending.delete(request);
      lastFinishedAt = Date.now();
    };
    page.on('request', onRequest);
    page.on('requestfinished', onSettled);
    page.on('requestfailed', onSettled);
    return {
      lastFinishedAt: () => lastFinishedAt,
      pending: () => [...pending.values()],
      stop: () => {
        page.off('request', onRequest);
        page.off('requestfinished', onSettled);
        page.off('requestfailed', onSettled);
      },
    };
  }

  public async beginDomSettle(
    page: Page,
    options: {
      quietMs?: number | undefined;
      maxMs?: number | undefined;
      /**
       * Also wait for the page's own requests: a single-page app renders its
       * real UI once its config request comes back. Create it with
       * `watchNetwork` before the navigation.
       */
      network?: NetworkWatch | undefined;
      /** An open stream stops counting after this grace. */
      streamGraceMs?: number | undefined;
    } = {},
  ): Promise<{
    settle: (signal?: AbortSignal) => Promise<DomSettleResult>;
    stop: () => Promise<void>;
  }> {
    const quietMs = options.quietMs ?? 300;
    const maxMs = options.maxMs ?? 1500;
    const network = options.network;
    const streamGraceMs = options.streamGraceMs ?? 1500;
    const pollMs = 50;
    const navGenAtInstall = getTrackedMainDocumentGeneration(page);

    // Chromium fires Runtime.executionContextsCleared (destroying the old
    // document's probe handle) milliseconds before Page.frameNavigated updates
    // page.url() and main-document responseStatus. Returning immediately on
    // probe loss during a commit produces a torn snapshot (old URL/status with
    // new DOM). Wait for any in-flight main-document navigation to finish
    // committing and reach domcontentloaded within the remaining settle budget.
    const waitForNavigationCommit = async (
      startedAt: number,
      signal: AbortSignal | undefined,
      error: unknown,
    ): Promise<{ stable: boolean; waitedMs: number }> => {
      const remaining = () => Math.max(0, maxMs - (Date.now() - startedAt));
      const contextDestroyed = isNavigationContextDestroyedError(error);
      let navigated =
        hasPendingMainDocumentNavigation(page) ||
        getTrackedMainDocumentGeneration(page) > navGenAtInstall;

      if (!navigated && !contextDestroyed) {
        return { stable: true, waitedMs: Date.now() - startedAt };
      }

      if (!navigated && contextDestroyed && !isPageClosedSafe(page)) {
        navigated = await waitForMainDocumentState(
          page,
          () =>
            hasPendingMainDocumentNavigation(page) ||
            getTrackedMainDocumentGeneration(page) > navGenAtInstall,
          Math.min(remaining(), 250),
          signal,
        );
      }

      while (!signal?.aborted && !isPageClosedSafe(page) && remaining() > 0) {
        if (hasPendingMainDocumentNavigation(page)) {
          const committed = await waitForMainDocumentState(
            page,
            () => !hasPendingMainDocumentNavigation(page),
            remaining(),
            signal,
          );
          if (!committed) break;
        }
        if (navigated && !signal?.aborted && !isPageClosedSafe(page)) {
          await waitForDomContentLoadedBounded(page, remaining(), signal);
        }
        if (!hasPendingMainDocumentNavigation(page)) break;
      }

      const elapsed = Date.now() - startedAt;
      if (
        signal?.aborted ||
        (hasPendingMainDocumentNavigation(page) && elapsed >= maxMs)
      ) {
        return { stable: false, waitedMs: elapsed };
      }
      return { stable: true, waitedMs: elapsed };
    };

    let installed: JSHandle<{
      state: () => { structural: number; lastAt: number; now: number };
      stop: () => void;
    }>;
    try {
      installed = await page.evaluateHandle(() => {
        let structural = 0;
        let lastAt = performance.now();
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            if (record.type !== 'childList') continue;
            if (!record.addedNodes.length && !record.removedNodes.length)
              continue;
            structural += 1;
            lastAt = performance.now();
            return;
          }
        });
        observer.observe(document, { childList: true, subtree: true });
        return {
          state: () => ({ structural, lastAt, now: performance.now() }),
          stop: () => observer.disconnect(),
        };
      });
    } catch (installError) {
      // A page that cannot be instrumented (closing, detached) simply does not
      // settle; if a navigation destroyed the execution context mid-commit,
      // wait for the replacement document to commit before returning.
      return {
        settle: async (signal?: AbortSignal) =>
          waitForNavigationCommit(Date.now(), signal, installError),
        stop: async () => {},
      };
    }
    let stopped = false;
    let disconnected = false;
    const disconnect = async () => {
      if (disconnected) return;
      disconnected = true;
      await installed.evaluate((probe) => probe.stop()).catch(() => {});
    };
    return {
      settle: async (signal?: AbortSignal): Promise<DomSettleResult> => {
        // Measured from here, not from `beginDomSettle`: an action installs the
        // observer before it acts and settles afterwards, and its own duration
        // must not eat the quiet window that follows it.
        const startedAt = Date.now();
        let lastStructural = 0;
        try {
          for (;;) {
            const observedAt = Date.now();
            if (signal?.aborted)
              return withStructuralMutations(
                { stable: false, waitedMs: observedAt - startedAt },
                lastStructural,
              );
            let state: {
              structural: number;
              lastAt: number;
              now: number;
            } | null;
            let evalError: unknown;
            try {
              state = await installed.evaluate((probe) => probe.state());
            } catch (error) {
              state = null;
              evalError = error;
            }
            const now = Date.now();
            const elapsed = now - startedAt;
            if (!state) {
              return await waitForNavigationCommit(
                startedAt,
                signal,
                evalError,
              );
            }
            lastStructural = state.structural;
            // With no structural change yet the page is already as it will be
            // (a value change does not rearrange anything): wait out the quiet
            // window once and stop. After a change, wait for the UI to finish.
            const quietFor =
              state.structural > 0 ? state.now - state.lastAt : elapsed;
            const networkQuiet = network
              ? now - network.lastFinishedAt() >= quietMs
              : true;
            const requestInFlight = network
              ? network
                  .pending()
                  .some(
                    (requestStartedAt) =>
                      now - requestStartedAt < streamGraceMs,
                  )
              : false;
            const navPending = hasPendingMainDocumentNavigation(page);
            if (
              quietFor >= quietMs &&
              networkQuiet &&
              !requestInFlight &&
              !navPending
            )
              return withStructuralMutations(
                { stable: true, waitedMs: elapsed },
                state.structural,
              );
            if (elapsed >= maxMs)
              return withStructuralMutations(
                { stable: false, waitedMs: elapsed },
                state.structural,
              );
            await new Promise((resolve) => setTimeout(resolve, pollMs));
          }
        } finally {
          await disconnect();
        }
      },
      stop: async () => {
        if (stopped) return;
        stopped = true;
        // A denied, timed-out or detached action may skip settle().
        await disconnect();
        await installed.dispose().catch(() => {});
      },
    };
  }

  /**
   * Records a successful action that can change page or form state. It does
   * not participate in the repeat guard itself, but it breaks a run of
   * identical clicks so "submit, fix a field, submit" is not mistaken for a
   * loop. The page fingerprint cannot see typed values, so the action itself
   * is the evidence that the state moved.
   */
  public recordStateChange(actionName: string, targetKey: string): void {
    this.actionHistory.push({
      actionKey: `${actionName}:${targetKey}`,
      preFingerprint: '',
      postFingerprint: '',
      stateChanged: true,
      isBarrier: true,
    });
    if (this.actionHistory.length > 50) this.actionHistory.shift();
  }

  /**
   * Calculates a structural page fingerprint to detect loops.
   */
  public computeFingerprint(snapshot: BrowserSnapshot): string {
    // The previous URL/title/node-count fingerprint treated a wizard's
    // successive buttons as identical whenever each DOM replacement kept
    // the same number of nodes. Node IDs can also be reused across fresh
    // snapshots. Hash stable *semantic structure* in DOM document order
    // (never nodeId, focused, bounds, or capturedAt); no raw labels leave
    // this process.
    const controls = snapshot.nodes
      .filter(
        (node) =>
          node.visible &&
          !node.sensitive &&
          node.role !== 'generic' &&
          node.name.length > 0,
      )
      .map((node) => {
        const name = node.name.slice(0, 160);
        const text =
          typeof node.text === 'string' && node.text.length > 0
            ? node.text.slice(0, 160)
            : '';
        const value =
          typeof node.value === 'string' ? node.value.slice(0, 120) : '';
        return JSON.stringify([
          node.frameId,
          node.role,
          name,
          node.enabled,
          Boolean(node.selected),
          Boolean(node.invalid),
          node.ariaPageNumber ?? '',
          value,
          text !== name ? text : '',
        ]);
      });
    const stateDigest = getSnapshotStateDigest(snapshot) ?? '';
    const raw = JSON.stringify([
      snapshot.displayUrl,
      snapshot.title,
      snapshot.nodes.length,
      controls,
      stateDigest,
    ]);
    return createHash('sha256').update(raw).digest('hex').slice(0, 16);
  }

  /**
   * Records a completed action with its pre- and post-action fingerprints.
   * Never throws post-dispatch: loop refusal belongs in assertActionPermitted.
   */
  public recordActionCompleted(
    actionName: string,
    targetKey: string,
    preFingerprint: string,
    postFingerprint: string,
  ): void {
    const actionKey = `${actionName}:${targetKey}`;
    this.actionHistory.push({
      actionKey,
      preFingerprint,
      postFingerprint,
      stateChanged: preFingerprint !== postFingerprint,
    });
    if (this.actionHistory.length > 50) {
      this.actionHistory.shift();
    }
  }

  /**
   * Records an action execution and checks for infinite loop repetitions.
   */
  public recordAction(
    actionName: string,
    targetKey: string,
    fingerprint: string,
  ): void {
    this.assertActionPermitted(actionName, targetKey, fingerprint);
    this.recordActionCompleted(actionName, targetKey, fingerprint, fingerprint);
  }

  /** Reject loops before potentially mutating browser actions are dispatched.
   * A post-click failure cannot retroactively undo the browser side effect. */
  public assertActionPermitted(
    actionName: string,
    targetKey: string,
    fingerprint: string,
  ): void {
    const actionKey = `${actionName}:${targetKey}`;

    // Navigating to the current URL reloads the document. Repeated reloads
    // are a valid stability test: allow the initial load plus three refreshes
    // (and a few recovery attempts), without weakening inert-click protection.
    // The ordinary task/case action budget still bounds navigation loops.
    const repeatLimit =
      actionName === 'navigate'
        ? Math.max(10, this.maxRepeatedActions)
        : this.maxRepeatedActions;

    // Rule A: consecutive inert repetitions on the same actionKey and resulting
    // fingerprint. Real state transitions (stateChanged === true) never count
    // as inert repeats, while a tail returning to the same postFingerprint
    // keeps earlier inert counts so stable->stable x2 + temp->stable + stable
    // still refuses the 4th attempt before dispatch.
    let inertCount = 0;
    for (let i = this.actionHistory.length - 1; i >= 0; i--) {
      const prev = this.actionHistory[i]!;
      if (
        prev.isBarrier ||
        prev.actionKey !== actionKey ||
        prev.postFingerprint !== fingerprint
      ) {
        break;
      }
      if (!prev.stateChanged) {
        inertCount++;
      }
    }
    if (inertCount >= repeatLimit - 1) {
      throw new Error(
        `${STABLE_REASON_CODES.REPEATED_ACTION_LIMIT}: Action '${actionName}' on target '${targetKey}' repeated ${inertCount + 1} times on identical page state.`,
      );
    }

    // Rule B: bounded cyclic loop detection (period p in {2, 3, 4}) without an
    // intervening recordStateChange barrier. Permits two complete rounds (e.g.
    // 3-state sort or pagination 1->2->1 plus re-verify) and stops before
    // dispatching the 3rd round at the same (actionKey, preFingerprint) entry.
    if (actionName !== 'navigate') {
      const allowedRounds = Math.max(2, this.maxRepeatedActions - 1);
      const historyLen = this.actionHistory.length;
      for (const period of [2, 3, 4] as const) {
        const windowSize = period * allowedRounds;
        if (historyLen < windowSize) continue;
        const start = historyLen - windowSize;
        let isClosedCycle = true;
        for (let offset = 0; offset < windowSize; offset++) {
          const entry = this.actionHistory[start + offset]!;
          if (entry.isBarrier) {
            isClosedCycle = false;
            break;
          }
          const roundEntry = this.actionHistory[start + (offset % period)]!;
          if (
            entry.actionKey !== roundEntry.actionKey ||
            entry.preFingerprint !== roundEntry.preFingerprint ||
            entry.postFingerprint !== roundEntry.postFingerprint
          ) {
            isClosedCycle = false;
            break;
          }
          const nextPre =
            offset + 1 < windowSize
              ? this.actionHistory[start + offset + 1]!.preFingerprint
              : fingerprint;
          if (entry.postFingerprint !== nextPre) {
            isClosedCycle = false;
            break;
          }
        }
        if (!isClosedCycle) continue;
        const cycleEntry = this.actionHistory[start]!;
        if (
          cycleEntry.actionKey === actionKey &&
          cycleEntry.preFingerprint === fingerprint
        ) {
          throw new Error(
            `${STABLE_REASON_CODES.REPEATED_ACTION_LIMIT}: Action '${actionName}' on target '${targetKey}' entered round ${allowedRounds + 1} of a ${period}-step state cycle.`,
          );
        }
      }
    }
  }

  /**
   * Tracks non-destructive recovery attempts.
   */
  public recordRecoveryAttempt(): void {
    this.recoveryCount++;
    if (this.recoveryCount > this.maxRecoveries) {
      throw new Error(
        `${STABLE_REASON_CODES.REPEATED_ACTION_LIMIT}: Maximum non-destructive recoveries (${this.maxRecoveries}) exceeded.`,
      );
    }
  }

  public resetRecoveries(): void {
    this.recoveryCount = 0;
  }
}
